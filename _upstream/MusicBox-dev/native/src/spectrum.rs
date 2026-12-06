//! 实时频谱分析（旁路只读）
//!
//! 本模块只在渲染线程中「读取」已经发给设备的交错采样做分析，绝不写回
//! `audio_data`，因此不会影响 WASAPI 独占 + bit-perfect 的实际输出数据。
//!
//! 数据流：
//! 渲染循环在 EQ 之后、编码/写设备之前，把 `&audio_data[..samples_read]`
//! 交给 [`SpectrumAnalyzer::push_interleaved`]；分析器内部把多声道平均成
//! mono，累计 [`HOP_SIZE`] 个样本就做一次 [`FFT_SIZE`] 点 Hann 窗 FFT，
//! 把能量映射到 64 段对数频段，做指数平滑后写入全局快照。
//! `get_spectrum()` 只读快照，因此调用是 O(64) 且无锁竞争。
//!
//! 没有新音频时（暂停 / 停止 / 静音），快照按时间过期衰减到接近 0，
//! 不会保留旧值，也不会产生 NaN。

use parking_lot::RwLock;
use std::sync::Arc;
use std::sync::OnceLock;
use std::time::Instant;

/// 频段数量（契约固定为 64）
pub const BAND_COUNT: usize = 64;
/// FFT 点数
pub const FFT_SIZE: usize = 2048;
/// 每次分析消耗的 mono 样本数
pub const HOP_SIZE: usize = 1024;

/// 频段范围下限（Hz）
const MIN_FREQ: f32 = 40.0;
/// 频段范围上限（Hz）
const MAX_FREQ: f32 = 16_000.0;
/// dB 映射下限
const MIN_DB: f32 = -72.0;
/// dB 映射上限
const MAX_DB: f32 = -12.0;
/// 起音平滑系数（越大越灵敏）
const ATTACK: f32 = 0.55;
/// 释放平滑系数（越小衰减越慢）
const RELEASE: f32 = 0.12;
/// 快照过期宽限时间（毫秒），超过后开始按时间衰减
const STALE_GRACE_MS: f32 = 60.0;

/// 全局频谱快照：渲染线程写，`get_spectrum()` 读
struct SpectrumSnapshot {
    /// 64 段对数能量，范围 0.0..=1.0
    values: [f32; BAND_COUNT],
    /// 最后一次写入时间，用于无音频时衰减
    updated_at: Instant,
    /// 每毫秒的释放系数（由分析器的 hop 时长换算）
    release_per_ms: f32,
}

impl SpectrumSnapshot {
    fn new() -> Self {
        Self {
            values: [0.0; BAND_COUNT],
            updated_at: Instant::now(),
            // 默认按 48kHz / HOP_SIZE 估算，分析器启动后会覆盖
            release_per_ms: (1.0 - RELEASE).powf(1.0 / (HOP_SIZE as f32 / 48_000.0 * 1000.0)),
        }
    }

    /// 读取快照并扣除过期时间
    fn read_decayed(&self) -> [f32; BAND_COUNT] {
        let elapsed_ms = self.updated_at.elapsed().as_secs_f32() * 1000.0;
        if elapsed_ms <= STALE_GRACE_MS {
            return self.values;
        }

        let factor = self
            .release_per_ms
            .powf(elapsed_ms - STALE_GRACE_MS)
            .clamp(0.0, 1.0);

        let mut out = [0.0f32; BAND_COUNT];
        for (slot, value) in out.iter_mut().zip(self.values.iter()) {
            let decayed = value * factor;
            // 收敛到 0，避免留下极小值或非有限值
            *slot = if decayed.is_finite() && decayed > 1e-4 {
                decayed
            } else {
                0.0
            };
        }
        out
    }
}

static SNAPSHOT: OnceLock<Arc<RwLock<SpectrumSnapshot>>> = OnceLock::new();

fn snapshot_cell() -> &'static Arc<RwLock<SpectrumSnapshot>> {
    SNAPSHOT.get_or_init(|| Arc::new(RwLock::new(SpectrumSnapshot::new())))
}

/// 读取当前频谱快照（长度固定 [`BAND_COUNT`]，值域 0.0..=1.0）
pub fn snapshot() -> Vec<f32> {
    let cell = snapshot_cell();
    let values = cell.read().read_decayed();
    values.to_vec()
}

/// 读取当前频谱快照为定长数组版本
#[allow(dead_code)]
pub fn snapshot_array() -> [f32; BAND_COUNT] {
    snapshot_cell().read().read_decayed()
}

/// 把快照清零（停止播放或销毁引擎时使用）
#[allow(dead_code)]
pub fn reset_snapshot() {
    let cell = snapshot_cell();
    let mut guard = cell.write();
    guard.values = [0.0; BAND_COUNT];
    guard.updated_at = Instant::now();
}

/// 旁路频谱分析器，由渲染线程独占持有
pub struct SpectrumAnalyzer {
    sample_rate: f32,
    channels: usize,
    /// Hann 窗（周期窗）
    window: [f32; FFT_SIZE],
    /// 未分析的 mono 样本累积
    buffer: Vec<f32>,
    /// 每段频段对应的 bin 边界，长度 BAND_COUNT + 1
    band_edges: [usize; BAND_COUNT + 1],
    /// 当前平滑后的能量
    levels: [f32; BAND_COUNT],
    /// 释放系数（每毫秒）
    release_per_ms: f32,
    /// 交织缓冲区余量（续到下次调用）
    leftover: Vec<f32>,
}

impl SpectrumAnalyzer {
    /// 以「上次分析的时间」创建分析器（用于过期衰减基准）
    ///
    /// `sample_rate` 来自设备格式（44.1k/48k/96k/192k 等），`channels` 为设备声道数。
    pub fn new(sample_rate: u32, channels: usize) -> Self {
        let sample_rate = if sample_rate == 0 {
            48_000.0
        } else {
            sample_rate as f32
        };
        let channels = channels.max(1);

        let mut window = [0.0f32; FFT_SIZE];
        // 周期 Hann 窗，避免首尾样本被重复计权
        for (n, slot) in window.iter_mut().enumerate() {
            let phase = 2.0 * std::f32::consts::PI * n as f32 / FFT_SIZE as f32;
            *slot = 0.5 - 0.5 * phase.cos();
        }

        let hop_ms = HOP_SIZE as f32 / sample_rate * 1000.0;
        let release_per_ms = (1.0 - RELEASE).powf(1.0 / hop_ms.max(0.1));

        let mut analyzer = Self {
            sample_rate,
            channels,
            window,
            buffer: Vec::with_capacity(FFT_SIZE * 2),
            band_edges: [0; BAND_COUNT + 1],
            levels: [0.0; BAND_COUNT],
            release_per_ms,
            leftover: Vec::with_capacity(channels - 1),
        };
        analyzer.recompute_band_edges();

        // 初始化全局快照的衰减基准
        let cell = snapshot_cell();
        let mut guard = cell.write();
        guard.release_per_ms = release_per_ms;
        guard.updated_at = Instant::now();

        analyzer
    }

    /// 更新采样率/声道数（设备格式变化时重建分析器即可）
    #[allow(dead_code)]
    pub fn reconfigure(&mut self, sample_rate: u32, channels: usize) {
        *self = Self::new(sample_rate, channels);
    }

    /// 清空累积与残留（seek / 停止后调用，避免把跳转前后的数据混进同一窗）
    pub fn reset(&mut self) {
        self.buffer.clear();
        self.leftover.clear();
    }

    /// 按当前采样率计算 64 段对数频段对应的 bin 边界
    fn recompute_band_edges(&mut self) {
        let max_bin = FFT_SIZE / 2;
        let bin_hz = self.sample_rate / FFT_SIZE as f32;
        let ratio = (MAX_FREQ / MIN_FREQ).powf(1.0 / BAND_COUNT as f32);

        let mut edge = ((MIN_FREQ / bin_hz).round() as usize).max(1);
        edge = edge.min(max_bin.saturating_sub(1));

        for i in 0..=BAND_COUNT {
            let bin = if i == BAND_COUNT {
                max_bin
            } else {
                let freq = MIN_FREQ * ratio.powi(i as i32);
                let bin = (freq / bin_hz).round() as usize;
                bin.max(edge).min(max_bin.saturating_sub(1))
            };
            self.band_edges[i] = bin;
            // 每段至少一个 bin，且保持单调
            edge = (bin + 1).min(max_bin.saturating_sub(1));
        }
        self.band_edges[BAND_COUNT] = max_bin;
    }

    /// 喂入设备交错样本（只读，不修改输入）
    ///
    /// 调用方只需传入 `samples_read` 有效范围内的数据，
    /// underrun 补的 0 不会被错误地当成满窗静音。
    pub fn push_interleaved(&mut self, samples: &[f32]) {
        if samples.is_empty() {
            return;
        }

        let channels = self.channels;
        let mut index = 0usize;

        // 上次调用剩下的不完整帧先拼上
        if !self.leftover.is_empty() {
            let need = channels - self.leftover.len();
            let take = need.min(samples.len());
            self.leftover.extend_from_slice(&samples[..take]);
            index = take;
            if self.leftover.len() == channels {
                let mono: f32 = self.leftover.iter().sum::<f32>() / channels as f32;
                self.buffer.push(mono);
                self.leftover.clear();
            }
        }

        let rest = &samples[index..];
        let frames = rest.len() / channels;
        for frame in rest[..frames * channels].chunks_exact(channels) {
            let mono = frame.iter().sum::<f32>() / channels as f32;
            self.buffer.push(mono);
        }

        let tail = &rest[frames * channels..];
        if !tail.is_empty() {
            self.leftover.extend_from_slice(tail);
        }

        while self.buffer.len() >= FFT_SIZE {
            self.analyze_window();
            // 丢弃已分析的 hop，保留重叠部分
            self.buffer.copy_within(HOP_SIZE.., 0);
            let new_len = self.buffer.len() - HOP_SIZE;
            self.buffer.truncate(new_len);
        }
    }

    /// 对当前窗做一次 FFT + 频段能量映射
    fn analyze_window(&mut self) {
        debug_assert!(self.buffer.len() >= FFT_SIZE);

        // 加 Hann 窗后做实数 FFT（虚部为 0）
        let mut re = [0.0f32; FFT_SIZE];
        let mut im = [0.0f32; FFT_SIZE];
        for i in 0..FFT_SIZE {
            re[i] = self.buffer[i] * self.window[i];
        }
        fft_in_place(&mut re, &mut im);

        // 幅度归一化：|X| / (N/2)
        let scale = 2.0 / FFT_SIZE as f32;
        let max_bin = FFT_SIZE / 2;

        for band in 0..BAND_COUNT {
            let lo = self.band_edges[band].min(max_bin - 1);
            let hi = self.band_edges[band + 1].clamp(lo + 1, max_bin);

            let mut sum = 0.0f32;
            for bin in lo..hi {
                let mag = (re[bin] * re[bin] + im[bin] * im[bin]).sqrt() * scale;
                sum += mag;
            }
            let mag = sum / (hi - lo) as f32;

            // 幅度 -> dB -> 0..1
            let db = 20.0 * (mag.max(1e-9)).log10();
            let target = ((db - MIN_DB) / (MAX_DB - MIN_DB)).clamp(0.0, 1.0);

            // 起音快、释放慢的指数平滑
            let coeff = if target > self.levels[band] {
                ATTACK
            } else {
                RELEASE
            };
            let next = self.levels[band] + coeff * (target - self.levels[band]);
            self.levels[band] = if next.is_finite() {
                next.clamp(0.0, 1.0)
            } else {
                0.0
            };
        }

        // 写入全局快照
        let cell = snapshot_cell();
        let mut guard = cell.write();
        guard.values = self.levels;
        guard.updated_at = Instant::now();
        guard.release_per_ms = self.release_per_ms;
    }
}

/// 原地 radix-2 基 2 FFT（长度必须是 2 的幂）
///
/// 零新依赖：蝶形运算的旋转因子用查表方式每次现算，长度固定 2048，开销可忽略。
fn fft_in_place(re: &mut [f32; FFT_SIZE], im: &mut [f32; FFT_SIZE]) {
    let n = FFT_SIZE;

    // 位反转置换
    let mut j = 0usize;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j |= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }

    // 蝶形运算
    let mut len = 2usize;
    while len <= n {
        let half = len / 2;
        let step = n / len;
        let mut start = 0usize;
        while start < n {
            for k in 0..half {
                let angle = -2.0 * std::f32::consts::PI * (k * step) as f32 / n as f32;
                let (wr, wi) = (angle.cos(), angle.sin());

                let idx_a = start + k;
                let idx_b = idx_a + half;
                let (ur, ui) = (re[idx_a], im[idx_a]);
                let (br, bi) = (re[idx_b], im[idx_b]);
                let vr = br * wr - bi * wi;
                let vi = br * wi + bi * wr;

                re[idx_a] = ur + vr;
                im[idx_a] = ui + vi;
                re[idx_b] = ur - vr;
                im[idx_b] = ui - vi;
            }
            start += len;
        }
        len <<= 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn sine(sample_rate: f32, freq: f32, amplitude: f32, frames: usize) -> Vec<f32> {
        (0..frames)
            .map(|i| amplitude * (2.0 * std::f32::consts::PI * freq * i as f32 / sample_rate).sin())
            .collect()
    }

    fn peak_band(levels: &[f32]) -> usize {
        levels
            .iter()
            .enumerate()
            .fold((0usize, -1.0f32), |acc, (i, &v)| {
                if v > acc.1 { (i, v) } else { acc }
            })
            .0
    }

    #[test]
    fn analyzer_maps_1khz_to_expected_band() {
        let sample_rate = 48_000u32;
        let channels = 2;
        let analyzer = SpectrumAnalyzer::new(sample_rate, channels);
        // 构造立体声交错数据
        let mono = sine(sample_rate as f32, 1_000.0, 0.5, 16_384);
        let mut interleaved = Vec::with_capacity(mono.len() * channels);
        for sample in &mono {
            interleaved.push(*sample);
            interleaved.push(*sample);
        }

        let mut analyzer = analyzer;
        analyzer.push_interleaved(&interleaved);
        let levels = snapshot_array();

        assert!(levels.iter().all(|v| v.is_finite()));
        assert!(levels.iter().all(|v| (0.0..=1.0).contains(v)));
        let peak = peak_band(&levels);
        // 1000Hz 按对数分段应落在第 33-35 段
        assert!(
            (33..=35).contains(&peak),
            "1kHz 峰值频段异常: {} (levels={:?})",
            peak,
            levels
        );
        assert!(levels[peak] > 0.3, "峰值能量过低: {}", levels[peak]);

        reset_snapshot();
        assert!(snapshot().iter().all(|v| *v == 0.0));
    }

    #[test]
    fn stale_snapshot_decays_to_zero() {
        let mut snapshot = SpectrumSnapshot::new();
        snapshot.values = [1.0; BAND_COUNT];
        snapshot.release_per_ms =
            (1.0 - RELEASE).powf(1.0 / (HOP_SIZE as f32 / 48_000.0 * 1000.0));
        snapshot.updated_at = Instant::now() - Duration::from_millis(5_000);

        let decayed = snapshot.read_decayed();
        assert!(
            decayed.iter().all(|v| *v == 0.0),
            "长时间无音频应衰减到 0，实际首值 {}",
            decayed[0]
        );

        // 刚更新的快照保持原值
        let mut fresh = SpectrumSnapshot::new();
        fresh.values = [0.5; BAND_COUNT];
        assert_eq!(fresh.read_decayed()[0], 0.5);
    }

    #[test]
    fn band_edges_are_monotonic_and_cover_range() {
        for sample_rate in [44_100u32, 48_000, 96_000, 192_000] {
            let analyzer = SpectrumAnalyzer::new(sample_rate, 2);
            let edges = analyzer.band_edges;
            assert!(
                edges.windows(2).all(|w| w[1] >= w[0]),
                "{} Hz 频段边界非单调: {:?}",
                sample_rate,
                edges
            );
            assert_eq!(edges[BAND_COUNT], FFT_SIZE / 2);
            let bin_hz = sample_rate as f32 / FFT_SIZE as f32;
            assert!(
                (edges[0] as f32 * bin_hz - MIN_FREQ).abs() <= 2.0 * bin_hz,
                "{} Hz 起始频段偏离 40Hz: {} Hz",
                sample_rate,
                edges[0] as f32 * bin_hz
            );
        }
    }
}
