/**
 * 「正在恢复上次的播放列表」这一瞬间的小信号。
 *
 * 为什么需要：电台模式下，播放列表一被替换就默认要按当前曲目重新生成歌单。
 * 但启动时恢复上次的播放状态，本来就是要把上次生成的歌单原样接上，
 * 这时必须让 MusicBoxAPI 知道「这次 setPlaylist 是恢复，不要重排」。
 *
 * 用它而不是层层往回调里加参数：恢复流程在 app 层，重排逻辑在 API 层，
 * 中间隔着 PlaybackController → PlaybackService → PlaybackApiAdapter 四层，
 * 为了一个一次性信号改四处接口不划算。
 */

let pending = false;

export function markRadioQueueRestorePending(): void {
    pending = true;
}

/** 消费一次信号；没有待处理信号时返回 false */
export function consumeRadioQueueRestorePending(): boolean {
    const value = pending;
    pending = false;
    return value;
}
