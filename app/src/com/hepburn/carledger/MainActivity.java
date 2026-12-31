package com.hepburn.carledger;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.Manifest;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.content.SharedPreferences;
import android.util.Base64;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.WebResourceResponse;
import android.widget.FrameLayout;

import java.io.ByteArrayOutputStream;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.SecureRandom;
import java.util.HashMap;
import java.util.Map;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * 车辆账本: 纯本地应用。
 * 页面打包在 APK 的 assets/ 里, 以 https://appassets.androidplatform.net/assets/ 的来源加载;
 * 数据直接请求深蓝云端, 不经过任何中间服务器。其中车况/充电等接口对页面的来源返回了跨域放行头,
 * 页面自己请求即可; 登录接口所在网关只放行深蓝自家域名, 页面直接请求会被同源策略拦下,
 * 所以这类请求(登录相关的三个接口)由原生层代发并加解密(见 NativeHttp)。
 */
public class MainActivity extends Activity {

    private static final String ASSET_HOST = "appassets.androidplatform.net";
    private static final String ASSET_PREFIX = "https://" + ASSET_HOST + "/assets/";
    private static final String START = ASSET_PREFIX + "index.html";

    private WebView web;
    private TokenBridge bridge;
    private boolean insetsPassed;
    // 保存收款码时如果系统要求存储权限(Android 8.0 - 9), 记下要保存的是哪一张, 用户授权后接着保存
    // 保存收款码时如果系统要求存储权限(Android 8.0 - 9), 记下要保存的是哪一张, 用户授权后接着保存
    private static final int REQ_SAVE = 7103;
    private String pendingSave;

    private void requestSavePermission(String which) {
        pendingSave = which;
        requestPermissions(new String[] { Manifest.permission.WRITE_EXTERNAL_STORAGE }, REQ_SAVE);
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // 启动瞬间(页面还没画出来)的底色: 和上次选定皮肤的第一帧一致, 避免闪一下别的颜色
        int launchBg = launchColor();
        getWindow().getDecorView().setBackgroundColor(launchBg);

        FrameLayout container = new FrameLayout(this);
        container.setBackgroundColor(launchBg);

        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);     // localStorage: 采样数据存在这里
        s.setAllowFileAccess(false);      // 页面不需要读本地文件
        s.setTextZoom(100);
        // 皮肤自带浅色或深色, 不让 WebView 按系统外观自行加深页面
        if (android.os.Build.VERSION.SDK_INT >= 29) {
            s.setAlgorithmicDarkeningAllowed(false);
        }
        web.setWebChromeClient(new WebChromeClient());
        web.setBackgroundColor(launchBg);
        bridge = new TokenBridge(this, this::setLightBars, this::requestSavePermission);
        web.addJavascriptInterface(bridge, "Android");
        NativeHttp.appCtx = getApplicationContext();
        web.addJavascriptInterface(new NativeHttp(), "NativeHttp");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView v, String url) {
                // 页面文档就绪后才能设置样式变量; 更早注入时 DOM 还不存在, 设置会落在空文档上
                insetsPassed = true;
                passInsets();
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                // 只允许打开内置页面, 页面里出现的其他链接一律不跳转
                return !req.getUrl().toString().startsWith(ASSET_PREFIX);
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest req) {
                // 把内置页面地址映射到 APK 的 assets/, 这样页面就有了一个 https 来源
                Uri u = req.getUrl();
                if (ASSET_HOST.equals(u.getHost())) {
                    String path = u.getPath();
                    if (path != null && path.startsWith("/assets/")) {
                        String name = path.substring("/assets/".length());
                        // 不允许借这个通道读到 assets 之外的路径
                        if (!name.contains("..") && !name.startsWith("/")) {
                            try {
                                InputStream in = getAssets().open(name);
                                String ext = name.contains(".") ? name.substring(name.lastIndexOf('.') + 1) : "";
                                String mime = "js".equals(ext) ? "application/javascript"
                                        : "json".equals(ext) ? "application/json"
                                        : "html".equals(ext) ? "text/html" : MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
                                Map<String, String> h = new HashMap<>();
                                h.put("Cache-Control", "no-cache");
                                h.put("Access-Control-Allow-Origin", "*");
                                // 图片是二进制, 不能声明成 utf-8(否则 WebView 会按文本解码, 图片显示不出来); 类型也直接写明, 不依赖系统表
                                boolean image = "jpg".equals(ext) || "jpeg".equals(ext) || "png".equals(ext) || "webp".equals(ext);
                                if (image) mime = "jpg".equals(ext) || "jpeg".equals(ext) ? "image/jpeg" : "webp".equals(ext) ? "image/webp" : "image/png";
                                return new WebResourceResponse(mime, image ? null : "utf-8", 200, "OK", h, in);
                            } catch (Exception ignored) {
                                // 文件不存在: 交给默认处理, 返回 404
                            }
                        }
                    }
                }
                return super.shouldInterceptRequest(v, req);
            }
        });

        container.addView(web, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(container);
        edgeToEdge();
        barsForSkin.run();
        watchKeyboard();
        web.loadUrl(START);

    }


    /**
     * 键盘避让。窗口是全屏沉浸模式(内容铺到系统栏下面), 键盘弹出时窗口不会自己缩小,
     * 清单里的 adjustResize 不起作用, 键盘会直接盖住弹层底部的输入框和按钮。
     * 这里监听窗口可用高度的变化, 算出键盘占用的高度(css px)告诉页面, 由页面给弹层留出空间。
     *
     * 新系统的 WebView 会自己给键盘让位(实测 Android 17: 键盘弹出时页面的可视区域缩到键盘上方,
     * 布局视口不变; Android 13 的 WebView 103 不会)。这时页面不能再留一次, 否则键盘被算两遍,
     * 面板被挤到屏幕顶端、压在状态栏上。所以先问页面: 可视区域比布局视口矮了多少。
     */
    private android.view.View.OnApplyWindowInsetsListener keyboardListener;
    private void watchKeyboard() {
        keyboardListener = (v, insets) -> {
            int bottom = insets.getSystemWindowInsetBottom();
            // 键盘收起时 bottom 等于导航栏高度; 大于导航栏高度的部分就是键盘
            int kb = Math.max(0, bottom - dimen(this, "navigation_bar_height"));
            if (web != null && kb != lastKb) {
                lastKb = kb;
                final int kbPx = kb;
                // WebView 自己的避让在这次回调之后才生效, 所以等一帧再量
                v.post(() -> sendKeyboard(kbPx));
            }
            return insets;
        };
        // 监听器要设在具体的 View 上: android.R.id.content 是承载整个窗口内容的 FrameLayout, 键盘弹出时它的可用高度会变化
        findViewById(android.R.id.content).setOnApplyWindowInsetsListener(keyboardListener);
    }
    private int lastKb = -1;

    /** 把键盘高度(css px)告诉页面; WebView 已经自己让出键盘的位置时告诉页面 0。 */
    private void sendKeyboard(final int kbPx) {
        if (web == null) return;
        float d = getResources().getDisplayMetrics().density;
        final int kbCss = Math.round(kbPx / d);
        // 可视区域比布局视口矮了多少(css px); 没有可视视口接口时为 -1
        String expr = "(window.visualViewport ? Math.round(innerHeight - visualViewport.height) : -1)";
        web.evaluateJavascript(expr, value -> {
            int self = -1;
            try { self = Integer.parseInt(value.replace("\"", "")); } catch (Exception ignored) { }
            // WebView 自己让出的高度达到了键盘高度的八成以上, 就认为它已经处理了
            int pass = (self >= 0 && self >= kbCss * 0.8f) ? 0 : kbCss;
            web.evaluateJavascript("window.__keyboard && window.__keyboard(" + pass + ")", null);
        });
    }

    /** 把状态栏/导航栏高度告诉页面: Android WebView 不支持 env(safe-area-inset-*), 顶栏会被状态栏挡住。 */
    private void passInsets() {
        if (web == null) return;
        int sbH = dimen(this, "status_bar_height");
        int navH = dimen(this, "navigation_bar_height");
        float d = getResources().getDisplayMetrics().density;
        String js = "(function(){var r=document.documentElement.style;"
                + "r.setProperty('--sb','" + Math.round(sbH / d) + "px');"
                + "r.setProperty('--nb','" + Math.round(navH / d) + "px')})()";
        web.evaluateJavascript(js, null);
    }

    private static int dimen(Context c, String name) {
        int id = c.getResources().getIdentifier(name, "dimen", "android");
        return id > 0 ? c.getResources().getDimensionPixelSize(id) : 0;
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) passInsets();
    }

    private void edgeToEdge() {
        Window w = getWindow();
        w.getDecorView().setSystemUiVisibility(
                View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                        | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
        w.setStatusBarColor(Color.TRANSPARENT);
        w.setNavigationBarColor(Color.TRANSPARENT);
    }

    private static final String UI_PREFS = "carledger_ui";
    private static final String KEY_SKIN = "skin";

    /** 每套皮肤的页面底色(与样式表里该皮肤的 --bg0 保持一致), 用作启动底色。未列出的皮肤名一律不认。 */
    private static final java.util.Map<String, String> SKIN_GROUNDS = new java.util.HashMap<>();
    static {
        SKIN_GROUNDS.put("ledger", "#F6F3EC");      // 账页: 米白纸面
        SKIN_GROUNDS.put("stone", "#E8E5DD");       // 石面: 哑光浅石
        SKIN_GROUNDS.put("instrument", "#000000");   // 仪表: 纯黑
        SKIN_GROUNDS.put("receipt", "#15130F");      // 凭条: 暖黑
        SKIN_GROUNDS.put("glass", "#0C1117");        // 玻璃: 冷蓝黑
        SKIN_GROUNDS.put("metal", "#17120D");        // 金属: 暗铜
    }

    /** 上次选定的皮肤(页面通过 setSkin 记下的)。未设置或未知时用默认皮肤。 */
    private String savedSkin() {
        String skin = getSharedPreferences(UI_PREFS, Context.MODE_PRIVATE).getString(KEY_SKIN, "ledger");
        return SKIN_GROUNDS.containsKey(skin) ? skin : "ledger";
    }

    /** 启动底色: 与上次选定皮肤的页面底色一致, 避免启动瞬间闪一下别的颜色。 */
    private int launchColor() {
        return Color.parseColor(SKIN_GROUNDS.get(savedSkin()));
    }

    /** 浅色皮肤的系统栏用深色图标, 深色皮肤用浅色图标。 */
    private boolean systemLight() {
        return skinIsLight(savedSkin());
    }

    static boolean skinIsLight(String skin) {
        return "ledger".equals(skin) || "stone".equals(skin);
    }

    private void setLightBars(boolean light) {
        View v = getWindow().getDecorView();
        int base = View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION;
        // LIGHT_STATUS_BAR / LIGHT_NAVIGATION_BAR 表示"系统栏为浅色背景, 图标用深色"
        int f = base | (light ? View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR : 0);
        v.setSystemUiVisibility(f);
    }

    private final Runnable barsForSkin = () -> {
        // 页面刚加载、还没应用皮肤时, 先按上次选定的皮肤设置一次, 避免启动瞬间状态栏看不清
        setLightBars(systemLight());
    };

    /**
     * 给页面用的 token 存取桥。token 用系统 Keystore 里的一把不可导出密钥做 AES-GCM 加密后才落盘,
     * 密钥不离开设备的安全硬件(有则用), 应用数据被拷走也解不开。
     */
    private static final class TokenBridge {
        private static final String PREFS = "carledger_secure";
        private static final String KEY_ALIAS = "carledger_token_key";
        private static final String KSP = "AndroidKeyStore";

        private final Context ctx;
        private static final String UI_PREFS = "carledger_ui";
        private static final String KEY_SKIN = "skin";

        private final Bars bars;
        private final Perms perms;

        interface Bars { void set(boolean light); }
        /** 需要 Android 8.0 - 9 的存储权限时, 请 Activity 去申请(申请权限必须有 Activity)。 */
        interface Perms { void requestSave(String which); }

        TokenBridge(Context ctx, Bars bars, Perms perms) {
            this.ctx = ctx.getApplicationContext();
            this.bars = bars;
            this.perms = perms;
        }

        /** 页面选定皮肤后调用: 原生层记下来, 下次启动时的底色与之匹配。 */
        @JavascriptInterface
        public void setSkin(String key) {
            if (key == null || !SKIN_GROUNDS.containsKey(key)) return;
            SharedPreferences p = ctx.getSharedPreferences(UI_PREFS, Context.MODE_PRIVATE);
            p.edit().putString(KEY_SKIN, key).apply();
        }

        /** 本机安装的版本号(例如 "2.1"), "关于"页面显示用。 */
        @JavascriptInterface
        public String appVersion() {
            try {
                return ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0).versionName;
            } catch (Exception e) {
                return "";
            }
        }

        /**
         * 在浏览器里打开项目主页。"关于"页面的链接。只接受 https 的 github.io / github.com 地址:
         * 页面里出现的其他链接一律不打开(WebView 本身也不跳转外部链接)。
         */
        @JavascriptInterface
        public void openUrl(String url) {
            if (url == null) return;
            android.net.Uri u = android.net.Uri.parse(url);
            String host = u.getHost() == null ? "" : u.getHost().toLowerCase();
            boolean ok = "https".equals(u.getScheme()) && (host.equals("github.com") || host.endsWith(".github.com") || host.equals("github.io") || host.endsWith(".github.io"));
            if (!ok) return;
            try {
                android.content.Intent i = new android.content.Intent(android.content.Intent.ACTION_VIEW, u);
                i.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(i);
            } catch (Exception ignored) {
                // 没有能打开网页的应用: 什么都不做
            }
        }

        /** 把 App 的主页链接分享给别的应用(系统分享面板)。 */
        @JavascriptInterface
        public void share(String text, String url) {
            if (url == null) return;
            android.content.Intent send = new android.content.Intent(android.content.Intent.ACTION_SEND);
            send.setType("text/plain");
            send.putExtra(android.content.Intent.EXTRA_TEXT, (text == null ? "" : text) + " " + url);
            android.content.Intent chooser = android.content.Intent.createChooser(send, "分享");
            chooser.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
            try {
                ctx.startActivity(chooser);
            } catch (Exception ignored) {
            }
        }

        /**
         * 把收款码保存到系统相册(Pictures/车辆账本)。只认 alipay / wechat 两个名字, 图片从 APK 里读, 不接受页面传来的路径或数据。
         * 返回给页面的结果码: 1 成功; 0 失败; -1 系统版本需要存储权限而用户没有授权(8.0 - 9)。Android 10 起写入相册不需要权限。
         */
        @JavascriptInterface
        public int saveDonate(String which) {
            boolean alipay = "alipay".equals(which);
            if (!alipay && !"wechat".equals(which)) return 0;
            String name = alipay ? "donate_alipay.jpg" : "donate_wechat.jpg";
            byte[] data;
            try (InputStream in = ctx.getAssets().open(name); ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
                byte[] buf = new byte[16384];
                for (int n; (n = in.read(buf)) > 0; ) bos.write(buf, 0, n);
                data = bos.toByteArray();
            } catch (Exception e) {
                return 0;
            }
            String title = alipay ? "车辆账本-支付宝收款码" : "车辆账本-微信收款码";
            if (Build.VERSION.SDK_INT >= 29) {
                // 同一张收款码只保留一份: 重复保存时先删掉上一次保存的, 免得相册里越存越多
                String file = title + ".jpg";
                ctx.getContentResolver().delete(MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                        MediaStore.Images.Media.DISPLAY_NAME + "=? AND " + MediaStore.Images.Media.RELATIVE_PATH + "=?",
                        new String[] { file, "Pictures/车辆账本/" });
                ContentValues v = new ContentValues();
                v.put(MediaStore.Images.Media.DISPLAY_NAME, file);
                v.put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg");
                v.put(MediaStore.Images.Media.RELATIVE_PATH, "Pictures/车辆账本");
                v.put(MediaStore.Images.Media.IS_PENDING, 1);
                Uri uri = ctx.getContentResolver().insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, v);
                if (uri == null) return 0;
                boolean ok = false;
                try (OutputStream out = ctx.getContentResolver().openOutputStream(uri)) {
                    out.write(data);
                    out.flush();
                    ok = true;
                } catch (Exception ignored) {
                }
                v.clear();
                v.put(MediaStore.Images.Media.IS_PENDING, 0);
                ctx.getContentResolver().update(uri, v, null, null);
                if (!ok) ctx.getContentResolver().delete(uri, null, null);
                return ok ? 1 : 0;
            }
            // Android 8.0 - 9: 写入相册需要存储权限。没授权时请 Activity 去申请, 授权后由 Activity 接着保存并把结果告诉页面
            if (ctx.checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
                perms.requestSave(which);   // 由 Activity 申请权限; 授权后它会再调用一次本方法
                return -1;
            }
            return writeLegacy(data, title) ? 1 : 0;
        }

        private boolean writeLegacy(byte[] data, String title) {
            File dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_PICTURES);
            File sub = new File(dir, "车辆账本");
            if (!sub.exists() && !sub.mkdirs()) return false;
            File f = new File(sub, title + ".jpg");
            try (OutputStream out = new FileOutputStream(f)) {
                out.write(data);
            } catch (Exception e) {
                return false;
            }
            ctx.sendBroadcast(new Intent(Intent.ACTION_MEDIA_SCANNER_SCAN_FILE, Uri.fromFile(f)));
            return true;
        }

        /** 状态栏高度(css px)。Android WebView 不支持 env(safe-area-inset-top), 由页面启动时主动来取。 */
        @JavascriptInterface
        public int insetTop() {
            return Math.round(dimen(ctx, "status_bar_height") / ctx.getResources().getDisplayMetrics().density);
        }

        /** 底部导航栏高度(css px) */
        @JavascriptInterface
        public int insetBottom() {
            return Math.round(dimen(ctx, "navigation_bar_height") / ctx.getResources().getDisplayMetrics().density);
        }

        /** 页面皮肤变化时同步系统栏图标颜色(浅色皮肤用深色图标)。 */
        @JavascriptInterface
        public void setLightBars(final boolean light) {
            new Handler(Looper.getMainLooper()).post(() -> bars.set(light));
        }

        private SecretKey key() throws Exception {
            KeyStore ks = KeyStore.getInstance(KSP);
            ks.load(null);
            SecretKey existing = (SecretKey) ks.getKey(KEY_ALIAS, null);
            // 旧版本的密钥声明了"初始向量必须由系统生成", 与自己传初始向量的加密方式冲突, 用它加密一律失败。
            // 那个版本下没有任何凭证能存进去, 所以直接删掉旧密钥重新生成, 不会丢失数据。
            if (existing != null && legacyKey(ks, existing)) { ks.deleteEntry(KEY_ALIAS); existing = null; }
            if (existing != null) return existing;
            KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KSP);
            kg.init(new KeyGenParameterSpec.Builder(KEY_ALIAS,
                    KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    // 允许调用方自带初始向量(每次写入都用 SecureRandom 生成新的, 不会重复)。
                    // 若声明"必须由系统随机生成", 则自己传初始向量的加密会被系统拒绝(keystore2 报 -55), 写入静默失败。
                    .setRandomizedEncryptionRequired(false)
                    .build());
            return kg.generateKey();
        }

        // 判断一把已存在的密钥是不是旧版本生成的(随机初始向量为强制): 试着用它加密一次, 失败即是旧密钥
        private boolean legacyKey(KeyStore ks, SecretKey k) {
            try {
                Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
                c.init(Cipher.ENCRYPT_MODE, k, new GCMParameterSpec(128, new byte[12]));
                c.doFinal(new byte[1]);
                return false;
            } catch (Exception e) {
                return true;
            }
        }

        @JavascriptInterface
        public String getToken() { return read("token"); }

        @JavascriptInterface
        public String setToken(String value) { return write("token", value); }

        /** 长期凭证, 用于 token 过期后自动续期, 这样用户不必反复短信登录 */
        @JavascriptInterface
        public String getRefresh() { return read("refresh"); }

        @JavascriptInterface
        public String setRefresh(String value) { return write("refresh", value); }

        /** 会员系统的 token(短信登录直接得到的那个)。车控凭证续期时需要它, 同样加密保存 */
        @JavascriptInterface
        public String getMember() { return read("member"); }

        @JavascriptInterface
        public String setMember(String value) { return write("member", value); }

        // 通用加密读写: 存储格式为 base64([12 字节 IV][AES-GCM 密文])
        private String read(String name) {
            try {
                String blob = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(name, null);
                if (blob == null || blob.isEmpty()) return "";
                byte[] all = Base64.decode(blob, Base64.NO_WRAP);
                if (all.length < 13) return "";
                Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
                c.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, all, 0, 12));
                return new String(c.doFinal(all, 12, all.length - 12), "UTF-8");
            } catch (Exception e) {
                // 解不开(例如系统还原后 Keystore 密钥丢失): 当作未登录, 让用户重新登录
                return "";
            }
        }

        // 返回空串表示成功, 否则返回失败原因(交给页面提示用户)
        private String write(String name, String value) {
            try {
                SharedPreferences p = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
                if (value == null || value.isEmpty()) {
                    p.edit().remove(name).apply();
                    return "";
                }
                byte[] iv = new byte[12];
                new SecureRandom().nextBytes(iv);
                Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
                c.init(Cipher.ENCRYPT_MODE, key(), new GCMParameterSpec(128, iv));
                byte[] enc = c.doFinal(value.getBytes("UTF-8"));
                byte[] all = new byte[iv.length + enc.length];
                System.arraycopy(iv, 0, all, 0, iv.length);
                System.arraycopy(enc, 0, all, iv.length, enc.length);
                p.edit().putString(name, Base64.encodeToString(all, Base64.NO_WRAP)).apply();
                return "";
            } catch (Exception e) {
                // 存不进去时页面下次读到的会是空值, 用户会看到需要重新登录
                android.util.Log.e("CarLedgerNet", "secure store write failed: " + e);
                return "存储失败: " + e.getClass().getSimpleName();
            }
        }
    }

    /**
     * 给页面用的深蓝加密接口代发桥。
     * 深蓝 app-api 网关只放行它自家域名, 页面直接请求会被同源策略拦下, 所以这类请求由原生层代发:
     * 页面只给出"调用哪个接口"和"明文参数", 加密、固定请求头、发送、响应解密都在这里完成。
     * 接口地址是写死的白名单, 页面不能指定任意地址; 请求头也是固定的, 页面不能注入。
     * 加密方式与深蓝官方 App 一致: 请求体 {"encStr": Base64(AES-256-CBC(明文 JSON))}。
     */
    private static final class NativeHttp {
        /** 应用上下文, 在 Activity 创建时赋值, 只用于读写会话 ID */
        private static Context appCtx;
        private static final String HOST = "https://app-api.deepal.com.cn";
        /** 接口白名单: 页面只能通过名字调用这几个接口 */
        private static final Map<String, String> PATHS = new HashMap<>();
        static {
            PATHS.put("captchaId", "/appapi/v1/support/tencentCaptcha/getCaptchaId");
            PATHS.put("sendSms", "/appapi/v1/message/msg/sendSmsBySceneCode");
            PATHS.put("login", "/appapi/v2/auth/login");
            // 登录成功后用它换取车控凭证。GET 请求, 不带请求体, 会员 token 放在 authorization 请求头
            PATHS.put("cacToken", "/appapi/v1/member/ms/cacToken");
            // 车控凭证有效期 1 小时, 过期后用它续期。请求体 {refreshToken}, 同时需要会员 token
            PATHS.put("refreshCac", "/appapi/v1/member/ms/refreshCacToken");
        }
        /** 云端报告类接口(域名 evapp.deepal.com.cn): 明文 GET, 需要 token 请求头和 Referer; 页面直接请求会被跨域策略拦下。
         *  接口名 -> 完整路径, 页面只能通过接口名调用白名单里的地址 */
        private static final String REPORT_HOST = "https://evapp.deepal.com.cn";
        private static final Map<String, String> REPORT_PATHS = new HashMap<>();
        static {
            // 行驶报告
            REPORT_PATHS.put("dayTrend", "/evapp/api/user/drivingreport/getDayTrend");               // 按月: 每日里程/能耗/时长
            REPORT_PATHS.put("dailyReport", "/evapp/api/user/drivingreport/getDailyReport");         // 按日: 行程明细
            REPORT_PATHS.put("monthTrend", "/evapp/api/user/drivingreport/getMonthOrYearTrend");
            // 充电报告(与官方 App 电池管理页相同)
            REPORT_PATHS.put("chargeMonth", "/evapp/api/ca/user/chargingreport/getChargingRecentOneMonth");   // 最近一个月
            REPORT_PATHS.put("chargeYear", "/evapp/api/ca/user/chargingreport/getChargingYear");              // 某一年, 按月汇总 + 明细
            REPORT_PATHS.put("chargeYears", "/evapp/api/ca/user/chargingreport/getYearList");                 // 有数据的年份
            // 车辆当前位置
            REPORT_PATHS.put("carLocation", "/app2/api/car/location");
            // 电池健康状态(官方电池管理模块的"电池状况"接口, 在车况域名上)
            REPORT_PATHS.put("batteryStatus", "/evapp/api/sl/batteryManager/getBatterySituation");
        }
        /** 不在 evapp 上的接口。充电报告在 dcf.changan.com.cn(官方 App 电池管理模块所用的域名, 与行驶报告不同);
         *  车辆位置和电池状况在车况域名 cy-m 上 */
        private static final String DCF_HOST = "https://dcf.changan.com.cn";
        private static final java.util.Set<String> ON_DCF = new java.util.HashSet<>(java.util.Arrays.asList("chargeMonth", "chargeYear", "chargeYears"));
        private static final String CY_HOST = "https://cy-m.shenlanche.com.cn";
        private static final java.util.Set<String> ON_CY = new java.util.HashSet<>(java.util.Arrays.asList("carLocation", "batteryStatus"));
        /** 上述接口允许的查询参数(白名单, 页面不能指定任意参数) */
        private static final java.util.Set<String> REPORT_PARAMS = new java.util.HashSet<>(java.util.Arrays.asList(
                "month", "day", "year", "vin", "mapType", "form"));
        /** 参数值的格式: 日期类为 6-8 位数字, 车架号为 17 位字母数字, 其余为短的字母数字组合 */
        private static boolean reportParamOk(String k, String v) {
            if (k.equals("vin")) return v.matches("[A-Za-z0-9]{17}");
            if (k.equals("year")) return v.matches("\\d{4}");   // 年份 4 位; 月份 6 位, 日期 8 位
            if (k.equals("mapType") || k.equals("form")) return v.matches("[A-Za-z0-9_]{1,16}");
            return v.matches("\\d{6,8}");
        }
        /** 行驶报告响应体上限(字节)。一个月的每日数据约 1-2KB, 留足余量 */
        private static final int REPORT_MAX_BODY = 262144;
        /** 深蓝 App 内置的常量, 名为公钥, 实际用作推导 AES 密钥的种子 */
        private static final String KEY_SEED = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAtBA64g3GUwh8gAtGzanHZsWlWpsyV50a0L/D7MLRgCzWNnMicoulzpFnlz8/JAvm/xF+LHubGgMRsR3DA39ZbxoigKDsCxJOm2Ymccuasm18i0ZFgxLCbhN93Vomf7nvliWNVCd0kp4I9uWK8Logurt8TwL0XVbl/v0xVS9ML12W/Aw10JwVfRyF6Si9t0lKa/RsgnREIO6mabBdekwG20Hq5yRNjGkGKDDixHx1XE5VJ0MV4av/Toy/xgkeHgJTV6gO3DFghFxeGM6uegDe9M8XgbeXvC9U3Jnxcc5nAHxXwChOj0+FEKz6bBONEECrz/jGDEs073xL4INyyQeEjQIDAQAB";
        /** 响应体上限(字节): 超过即视为异常响应并丢弃 */
        private static final int MAX_BODY = 65536;
        /** 与深蓝官方 App 相同的普通请求头(版本号等取官方 1.10.8 的值) */
        private static final Map<String, String> HEADERS = new HashMap<>();
        static {
            HEADERS.put("X-Deepal-App-Env", "normal");
            HEADERS.put("appId", "sl_android");
            HEADERS.put("Application-Version-Secret", "RELEASE_TIME");
            HEADERS.put("appversion", "1.10.8");
            HEADERS.put("osVersion", String.valueOf(android.os.Build.VERSION.SDK_INT));
            HEADERS.put("deviceName", android.net.Uri.encode(android.os.Build.MANUFACTURER + "_" + android.os.Build.MODEL));
            HEADERS.put("X-Deepal-Channel", "prod-self");
            HEADERS.put("X-Deepal-Reinforce", "true");
            HEADERS.put("X-Deepal-Build-Number", "default_version");
            HEADERS.put("X-Deepal-App-Code", "deepal_android");
            HEADERS.put("X-Deepal-App-Release-NO", "1");
            HEADERS.put("X-Deepal-App-Version-Type", "1");
        }
        /** 本机会话 ID: 首次使用时生成并保存, 之后一直沿用(与官方 cachedSessionId 的做法相同)。
         *  登录请求的 sessionKey 字段和请求头签名都用它。NativeHttp 是静态类, 所以通过页面保存不太方便, 这里用应用私有的偏好文件保存。 */
        private static String sessionId() {
            if (sid != null) return sid;
            android.content.SharedPreferences sp = appCtx.getSharedPreferences("carledger_session", Context.MODE_PRIVATE);
            sid = sp.getString("sid", "");
            if (sid.isEmpty()) {
                sid = java.util.UUID.randomUUID().toString();
                sp.edit().putString("sid", sid).apply();
            }
            return sid;
        }
        private static String sid;

        /** 请求头签名(与官方 BaseHeaderInterceptor / SignatureUseCase.signParams 相同) */
        private static Map<String, String> signHeaders(String path, String body, String s) {
            String ts = String.valueOf(System.currentTimeMillis());
            String nonce = java.util.UUID.randomUUID().toString();
            // 参与签名的项(按键名排序): body, key(占位符, 计算签名时换成会话 ID), noncestr, timestamp, url
            java.util.TreeMap<String, String> m = new java.util.TreeMap<>();
            m.put("url", path);
            m.put("noncestr", nonce);
            m.put("timestamp", ts);
            if (s != null && !s.isEmpty()) m.put("key", "#sign#key#");
            if (!body.isEmpty()) m.put("body", body);
            StringBuilder sp = new StringBuilder();
            for (Map.Entry<String, String> e : m.entrySet()) {
                if (sp.length() > 0) sp.append('&');
                sp.append(e.getKey()).append('=').append(e.getValue());
            }
            String joined = sp.toString();
            Map<String, String> h = new HashMap<>();
            h.put("X-Deepal-Crypto-Type", "Hash");
            h.put("X-Deepal-Crypto-Timestamp", ts);
            h.put("X-Deepal-Crypto-Noncestr", nonce);
            if (s != null && !s.isEmpty()) {
                String cut = joined.length() > 600 ? joined.substring(0, 600) : joined;
                h.put("X-Deepal-Crypto-Signature_str", android.net.Uri.encode(cut));
                h.put("X-Deepal-Crypto-SKey", md5(s));
                h.put("X-Deepal-Crypto-Signature", md5(joined.replace("#sign#key#", s)));
            }
            h.put("deviceId", s);
            return h;
        }

        private static String md5(String text) {
            try {
                byte[] d = java.security.MessageDigest.getInstance("MD5").digest(text.getBytes(StandardCharsets.UTF_8));
                StringBuilder sb = new StringBuilder(32);
                for (byte x : d) sb.append(String.format("%02x", x));
                return sb.toString();
            } catch (Exception e) {
                return "";
            }
        }

        /** RSA 公钥加密会话 ID, 结果做 Base64。登录请求的 sessionKey 字段用它 */
        private static String rsaSessionKey(String s) {
            try {
                byte[] der = Base64.decode(KEY_SEED, Base64.NO_WRAP);
                java.security.PublicKey pub = java.security.KeyFactory.getInstance("RSA")
                        .generatePublic(new java.security.spec.X509EncodedKeySpec(der));
                javax.crypto.Cipher cipher = javax.crypto.Cipher.getInstance("RSA/ECB/PKCS1Padding");
                cipher.init(javax.crypto.Cipher.ENCRYPT_MODE, pub);
                byte[] out = cipher.doFinal(s.getBytes(StandardCharsets.ISO_8859_1));
                return Base64.encodeToString(out, Base64.NO_WRAP);
            } catch (Exception e) {
                return "";
            }
        }

        /**
         * 调用一个深蓝加密接口。name 为白名单里的接口名, plainJson 为明文参数 JSON。
         * 返回深蓝接口的明文响应 JSON; 网络/解密失败时返回 {"success":false,"code":"-1","message":"..."}。
         * 原生桥方法运行在 WebView 的后台线程上, 不占用页面线程和主线程。
         */
        @JavascriptInterface
        public String call(String name, String plainJson) {
            String path = name == null ? null : PATHS.get(name);
            if (path == null || plainJson == null || plainJson.length() > 4096) return err("-2", "不支持的请求");
            String sid = sessionId();
            // GET 类接口(cacToken): 没有请求体, 会员 token 通过 authorization 请求头传递
            boolean isGet = "cacToken".equals(name);
            // 这两个接口需要在 authorization 请求头里带会员 token, 页面通过参数里的 token 字段传入
            boolean needsAuth = isGet || "refreshCac".equals(name);
            String authToken = "";
            if (needsAuth) {
                try {
                    org.json.JSONObject o = new org.json.JSONObject(plainJson);
                    authToken = o.optString("token", "");
                    // token 只是给请求头用的, 不放进请求体
                    if (!isGet) {
                        o.remove("token");
                        plainJson = o.toString();
                    }
                } catch (Exception e) {
                    return err("-2", "不支持的请求");
                }
                if (authToken.isEmpty()) return err("-2", "不支持的请求");
            }
            // 登录请求的 sessionKey(RSA 加密本机会话 ID)和 deviceId 由原生层填入, 保证与请求头签名用的是同一个会话 ID
            if ("login".equals(name)) {
                try {
                    org.json.JSONObject o = new org.json.JSONObject(plainJson);
                    o.put("sessionKey", rsaSessionKey(sid)).put("deviceId", sid);
                    plainJson = o.toString();
                } catch (Exception e) {
                    return err("-2", "不支持的请求");
                }
            }
            HttpURLConnection c = null;
            try {
                String bodyStr = isGet ? "" : "{\"encStr\":\"" + encrypt(plainJson) + "\"}";   // 请求体字符串, 签名要用它
                byte[] body = bodyStr.getBytes(StandardCharsets.UTF_8);
                c = (HttpURLConnection) new URL(HOST + path).openConnection();
                c.setConnectTimeout(15000);
                c.setReadTimeout(15000);
                c.setDoOutput(!isGet);
                c.setRequestMethod(isGet ? "GET" : "POST");
                if (needsAuth) c.setRequestProperty("authorization", authToken);
                c.setRequestProperty("Content-Type", "application/json; charset=UTF-8");
                c.setRequestProperty("appType", "android");
                c.setRequestProperty("User-Agent", "okhttp/4.9.3");
                // 关键: 这个头告诉服务器"请求体是加密的"。不带它时服务器不会解密, 而是把请求体当成空的,
                // 各接口于是报"xx不能为空"(例如发码报"场景编码不能为空")。官方 App 的 ParamsEncryptInterceptor 在加密的同时会带上它。
                if (!isGet) c.setRequestProperty("X-SL-AG-QF-5b689ecc", "true");
                for (Map.Entry<String, String> h : HEADERS.entrySet()) c.setRequestProperty(h.getKey(), h.getValue());
                for (Map.Entry<String, String> h : signHeaders(path, bodyStr, sid).entrySet()) c.setRequestProperty(h.getKey(), h.getValue());
                if (!isGet) {
                    c.setFixedLengthStreamingMode(body.length);
                    try (OutputStream os = c.getOutputStream()) {
                        os.write(body);
                    }
                }
                int status = c.getResponseCode();
                InputStream in = status >= 400 ? c.getErrorStream() : c.getInputStream();
                if (in == null) return err("-1", "网络连接失败");
                // 分段读取, 最多读到上限为止, 避免异常响应占满内存
                java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
                byte[] buf = new byte[4096];
                int n, total = 0;
                try (InputStream is = in) {
                    while ((n = is.read(buf)) > 0 && total < MAX_BODY) {
                        bo.write(buf, 0, n);
                        total += n;
                    }
                }
                String resp = new String(bo.toByteArray(), StandardCharsets.UTF_8);
                // 响应也可能加密: 响应头 x-sl-ag-sf-... 为 true 时, 响应体的 encStr 需要解密
                boolean sealed = false;
                for (Map.Entry<String, java.util.List<String>> h : c.getHeaderFields().entrySet()) {
                    if (h.getKey() != null && h.getKey().toLowerCase(java.util.Locale.ROOT).startsWith("x-sl-ag-sf-")) {
                        for (String v : h.getValue()) sealed |= "true".equalsIgnoreCase(v);
                    }
                }
                if (sealed) {
                    int i = resp.indexOf("\"encStr\":\"");
                    if (i >= 0) {
                        int j = resp.indexOf('"', i + 10);
                        if (j > i + 10) resp = decrypt(resp.substring(i + 10, j));
                    }
                }
                // 只记录接口名和响应长度, 不记录响应内容: 登录、换取凭证这类接口的响应里含有凭证本身
                android.util.Log.i("CarLedgerNet", name + " ok len=" + resp.length());
                return resp;
            } catch (Exception e) {
                android.util.Log.i("CarLedgerNet", name + " ERR " + e);
                return err("-1", "网络连接失败");
            } finally {
                if (c != null) c.disconnect();
            }
        }

        /** AES-256-CBC/PKCS5Padding。key 为 SHA-256 十六进制串的前 32 个字符, iv 为前 16 个字符(UTF-8 字节)。 */
        private static byte[] crypt(int mode, byte[] data) throws Exception {
            byte[] h = hex(sha256(KEY_SEED)).getBytes(StandardCharsets.UTF_8);
            javax.crypto.Cipher cipher = javax.crypto.Cipher.getInstance("AES/CBC/PKCS5Padding");
            cipher.init(mode, new javax.crypto.spec.SecretKeySpec(h, 0, 32, "AES"), new javax.crypto.spec.IvParameterSpec(h, 0, 16));
            return cipher.doFinal(data);
        }

        /**
         * 调用报告类接口。name 为 REPORT_PATHS 里的接口名, plainJson 为参数 {carId, token, month?, day?, year?, vin?}。
         * 这几个域名明文 GET 即可, 车控凭证放在 token 请求头, 并且必须带 Referer。
         * 返回接口的原始响应 JSON; 网络失败时返回 {"code":-1,"msg":"网络连接失败"}。
         */
        @JavascriptInterface
        public String report(String name, String plainJson) {
            String rp = name == null ? null : REPORT_PATHS.get(name);
            if (rp == null || plainJson == null || plainJson.length() > 2048) return err("-2", "不支持的请求");
            String carId, token;
            StringBuilder q = new StringBuilder();
            try {
                org.json.JSONObject o = new org.json.JSONObject(plainJson);
                carId = o.optString("carId", "");
                token = o.optString("token", "");
                if (carId.isEmpty() || token.isEmpty()) return err("-2", "不支持的请求");
                for (java.util.Iterator<String> it = o.keys(); it.hasNext(); ) {
                    String k = it.next();
                    // 只放行白名单里的参数, 值的格式由 reportParamOk 按参数名检查, 防止页面注入任意查询串
                    String v = o.optString(k, "");
                    if (REPORT_PARAMS.contains(k) && reportParamOk(k, v)) q.append(k).append('=').append(enc(v)).append('&');
                }
            } catch (Exception e) {
                return err("-2", "不支持的请求");
            }
            q.append("token=").append(enc(token)).append("&carId=").append(enc(carId));
            String host = ON_DCF.contains(name) ? DCF_HOST : ON_CY.contains(name) ? CY_HOST : REPORT_HOST;
            HttpURLConnection c = null;
            try {
                c = (HttpURLConnection) new URL(host + rp + "?" + q).openConnection();
                c.setConnectTimeout(15000);
                c.setReadTimeout(15000);
                c.setRequestMethod("GET");
                c.setRequestProperty("User-Agent", "okhttp/4.9.3");
                c.setRequestProperty("token", token);
                c.setRequestProperty("vcs-app-id", "changanEV");
                c.setRequestProperty("Referer", "https://car-report.deepal.com.cn/");
                int status = c.getResponseCode();
                InputStream in = status >= 400 ? c.getErrorStream() : c.getInputStream();
                if (in == null) return err("-1", "网络连接失败");
                java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
                byte[] buf = new byte[4096];
                int n, total = 0;
                try (InputStream is = in) {
                    while ((n = is.read(buf)) > 0 && total < REPORT_MAX_BODY) {
                        bo.write(buf, 0, n);
                        total += n;
                    }
                }
                String resp = new String(bo.toByteArray(), StandardCharsets.UTF_8);
                android.util.Log.i("CarLedgerNet", "report " + name + " status=" + status + " len=" + resp.length());
                return resp;
            } catch (Exception e) {
                android.util.Log.i("CarLedgerNet", "report " + name + " ERR " + e);
                return err("-1", "网络连接失败");
            } finally {
                if (c != null) c.disconnect();
            }
        }

        /** 查询参数编码 */
        private static String enc(String s) {
            try {
                return java.net.URLEncoder.encode(s, "UTF-8");
            } catch (Exception e) {
                return "";
            }
        }

        private static String encrypt(String plain) throws Exception {
            return Base64.encodeToString(crypt(javax.crypto.Cipher.ENCRYPT_MODE, plain.getBytes(StandardCharsets.UTF_8)), Base64.NO_WRAP);
        }

        private static String decrypt(String b64) throws Exception {
            return new String(crypt(javax.crypto.Cipher.DECRYPT_MODE, Base64.decode(b64, Base64.NO_WRAP)), StandardCharsets.UTF_8);
        }

        private static byte[] sha256(String s) throws Exception {
            return java.security.MessageDigest.getInstance("SHA-256").digest(s.getBytes(StandardCharsets.UTF_8));
        }

        private static String hex(byte[] b) {
            StringBuilder sb = new StringBuilder(b.length * 2);
            for (byte x : b) sb.append(String.format("%02x", x));
            return sb.toString();
        }

        /** 与深蓝接口的错误格式保持一致, 页面无需区分"接口报错"和"代发失败" */
        private static String err(String code, String message) {
            return "{\"success\":false,\"code\":\"" + code + "\",\"message\":\"" + message + "\"}";
        }
    }

    /** 皮肤自带外观, 不跟随系统的深浅色设置, 所以系统切换外观时这里什么都不用做(清单里声明了 uiMode, 页面不会重建)。 */
    @Override
    public void onConfigurationChanged(android.content.res.Configuration c) {
        super.onConfigurationChanged(c);
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] result) {
        super.onRequestPermissionsResult(code, perms, result);
        if (code != REQ_SAVE) return;
        String which = pendingSave;
        pendingSave = null;
        // 被拒绝: -2。告诉页面没保存成功, 由页面给出提示
        if (which == null || result.length == 0 || result[0] != PackageManager.PERMISSION_GRANTED) { saveResult(-2); return; }
        saveResult(bridge == null ? 0 : bridge.saveDonate(which));
    }

    /** 把"保存收款码"的结果交给页面显示提示。 */
    private void saveResult(int r) {
        if (web == null) return;
        web.evaluateJavascript("(window.__saveResult && window.__saveResult(" + r + "))", null);
    }

    @Override
    public void onBackPressed() {
        // 先问页面: 有弹层就关弹层, 不在首页就回首页。页面退到最上层了才退到后台
        if (web == null) { super.onBackPressed(); return; }
        web.evaluateJavascript("(window.__back && window.__back()) === true", value -> {
            // 页面脚本没加载好、或没有这个函数时, value 不是 "true", 按退到最上层处理
            boolean handled = "true".equals(value);
            if (!handled) moveTaskToBack(true);
        });
    }

    @Override
    protected void onDestroy() {
        if (web != null) web.destroy();
        super.onDestroy();
    }
}
