/**
 * 界面字体设置。
 *
 * 默认跟随系统字体（CSS 里 `--font-family` 就是系统栈）；
 * 用户可以在设置里填一个**本机已安装**的字体族名（例如「汉仪文黑」），
 * 这里把它拼到系统栈前面，只覆盖 `--font-family` 这一个 CSS 变量。
 *
 * 为什么只存字体族名、不打包字体文件：
 * 汉仪等商业字体不允许随软件分发；引用系统已安装字体不构成再分发，
 * 同时保留完整回退栈，用户没装该字体时界面照常（自动用系统字体）。
 */

/** 与 _tokens.scss 里的 --font-family 保持一致的系统栈 */
const SYSTEM_FONT_STACK = [
    'system-ui',
    '-apple-system',
    "'Segoe UI'",
    "'Microsoft YaHei UI'",
    "'PingFang SC'",
    "'Noto Sans CJK SC'",
    'sans-serif'
].join(', ');

class FontSettingsService {
    /**
     * 应用字体设置。
     *
     * Args:
     *     fontFamily: 用户填写的字体族名；空/空白表示跟随系统。
     */
    apply(fontFamily?: string | null): void {
        const name = String(fontFamily ?? '').trim();
        const root = document.documentElement;
        if (!name) {
            // 不写内联值 → 回落到 _tokens.scss 里的系统栈
            root.style.removeProperty('--font-family');
            return;
        }
        // 去掉引号后统一加双引号，避免用户输入带空格/逗号把 CSS 写坏
        const safeName = name.replace(/["']/g, '').replace(/[,;]/g, ' ').trim();
        if (!safeName) {
            root.style.removeProperty('--font-family');
            return;
        }
        root.style.setProperty('--font-family', `"${safeName}", ${SYSTEM_FONT_STACK}`);
    }

    /** 生成用于「预览」的完整字体栈文本 */
    resolveStack(fontFamily?: string | null): string {
        const name = String(fontFamily ?? '').trim();
        if (!name) return SYSTEM_FONT_STACK;
        const safeName = name.replace(/["']/g, '').replace(/[,;]/g, ' ').trim();
        return safeName ? `"${safeName}", ${SYSTEM_FONT_STACK}` : SYSTEM_FONT_STACK;
    }
}

export const fontSettingsService = new FontSettingsService();
