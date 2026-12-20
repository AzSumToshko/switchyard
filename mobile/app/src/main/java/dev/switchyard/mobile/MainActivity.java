package dev.switchyard.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.res.Configuration;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.text.InputType;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;

/**
 * Switchyard on the phone: a full-screen window onto the Switchyard that runs on the computer.
 * Everything it shows comes live from the computer over Tailscale, so there is nothing to keep
 * in sync. What lives here is only: which computer to talk to, the pairing cookie, and a clear
 * message when the computer cannot be reached. Because the page comes from the computer, the app
 * rarely needs replacing; when it does, the page says so and the browser fetches the new one.
 */
public class MainActivity extends Activity {
    private static final String KEY_SERVER = "server";
    private WebView web;
    private SharedPreferences prefs;
    /** True while the "cannot reach the computer" page is showing. */
    private boolean offline;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        prefs = getSharedPreferences("switchyard", MODE_PRIVATE);

        web = new WebView(this);
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(isNight() ? Color.rgb(0x0E, 0x0E, 0x10) : Color.rgb(0xF4, 0xF4, 0xF5));
        root.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);
        // The app draws behind the status and navigation bars; the page is kept clear of them,
        // and of the keyboard when it is up.
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            return WindowInsets.CONSUMED;
        });

        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setTextZoom(100);
        web.setBackgroundColor(Color.TRANSPARENT);
        web.setOverScrollMode(WebView.OVER_SCROLL_NEVER);
        // The pairing lives in a cookie; it has to survive the app being closed.
        CookieManager.getInstance().setAcceptCookie(true);
        // From Android 13 on, and always for apps built for Android 16, Back is delivered through
        // this callback; onBackPressed is no longer called, and without it Back would close the app.
        if (android.os.Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::handleBack);
        }
        web.addJavascriptInterface(new Bridge(), "SwitchyardApp");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri target = request.getUrl();
                Uri home = Uri.parse(server());
                // Only the computer's own pages open here; any other link goes to the browser.
                if (target.getHost() != null && target.getHost().equals(home.getHost()) && target.getPort() == home.getPort()) return false;
                // Only ordinary web links leave the app; anything else a page might carry is ignored.
                String scheme = target.getScheme() == null ? "" : target.getScheme().toLowerCase();
                if (!scheme.equals("https") && !scheme.equals("http")) return true;
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, target));
                } catch (Exception ignored) {
                    // no app can open it
                }
                return true;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) showOffline();
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                CookieManager.getInstance().flush();
            }
        });

        if (connect(getIntent())) return;
        if (server().isEmpty()) askServer();
        else open(getIntent());
    }

    private boolean isNight() {
        return (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
    }

    /** The address of the computer, without a trailing slash. */
    private String server() {
        return prefs.getString(KEY_SERVER, BuildConfig.DEFAULT_SERVER).trim().replaceAll("/+$", "");
    }

    /**
     * A switchyard://connect?server=http://host:port link names the computer to talk to, and may
     * carry a pairing code after a #. A new address is asked about before it is believed, since any
     * page can carry such a link. Returns true when it took over.
     */
    private boolean connect(Intent intent) {
        Uri link = intent == null ? null : intent.getData();
        if (link == null || !"switchyard".equals(link.getScheme()) || !"connect".equals(link.getHost())) return false;
        String asked = link.getQueryParameter("server");
        final String value = asked == null ? "" : asked.trim().replaceAll("/+$", "");
        if (!value.startsWith("http://") && !value.startsWith("https://")) return false;
        String code = link.getFragment();
        final String page = code != null && code.matches("[A-Za-z0-9-]{4,12}") ? "/pair#" + code : "/";
        if (value.equals(server())) {
            offline = false;
            web.loadUrl(value + page);
            return true;
        }
        String host = Uri.parse(value).getHost();
        new AlertDialog.Builder(this)
            .setTitle("Connect to this computer?")
            .setMessage(tailnet(host) ? value : value + "\n\nThis address is not on your Tailscale network. What you see and type would travel unencrypted. Connect only if you know this computer.")
            .setPositiveButton("Connect", (dialog, which) -> {
                prefs.edit().putString(KEY_SERVER, value).apply();
                offline = false;
                web.loadUrl(value + page);
            })
            .setNegativeButton("Cancel", (dialog, which) -> {
                if (server().isEmpty()) askServer();
                else open(null);
            })
            .setCancelable(false)
            .show();
        return true;
    }

    /** True for an address on a Tailscale network: 100.64.0.0/10, or a name under .ts.net. */
    static boolean tailnet(String host) {
        if (host == null) return false;
        if (host.toLowerCase().endsWith(".ts.net")) return true;
        String[] parts = host.split("\\.");
        if (parts.length != 4) return false;
        try {
            int a = Integer.parseInt(parts[0]), b = Integer.parseInt(parts[1]);
            return a == 100 && b >= 64 && b <= 127;
        } catch (NumberFormatException e) {
            return false;
        }
    }

    /** The task a switchyard://open?task=<id> link names, if it names one. */
    private static String taskOf(Uri link) {
        if (link == null || !"switchyard".equals(link.getScheme()) || !"open".equals(link.getHost())) return null;
        String id = link.getQueryParameter("task");
        return id != null && id.matches("[A-Za-z0-9_-]{1,64}") ? id : null;
    }

    /** Opens the computer's page, or the page a link pointed at when it belongs to the computer. */
    private void open(Intent intent) {
        offline = false;
        Uri link = intent == null ? null : intent.getData();
        Uri home = Uri.parse(server());
        String task = taskOf(link);
        if (task != null) {
            web.loadUrl(server() + "/#task=" + task);
            return;
        }
        boolean ours = link != null && !"switchyard".equals(link.getScheme()) && link.getHost() != null && link.getHost().equals(home.getHost()) && link.getPort() == home.getPort();
        web.loadUrl(ours ? link.toString() : server() + "/");
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (connect(intent)) return;
        // switchyard://open brings the app to the front; with ?task=<id> it opens that task on the page already showing.
        String task = taskOf(intent.getData());
        if (task != null && !offline && web.getUrl() != null && web.getUrl().startsWith(server())) web.evaluateJavascript("location.hash='task=" + task + "'", null);
        else if (task != null) open(intent);
        else if (intent.getData() != null && !"switchyard".equals(intent.getData().getScheme())) open(intent);
        else if (offline && !server().isEmpty()) open(null);
    }

    @Override
    protected void onResume() {
        super.onResume();
        // Coming back to the app is the natural moment to try again: Tailscale may be on now.
        if (offline && !server().isEmpty()) open(null);
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();
    }

    @Override
    public void onBackPressed() {
        handleBack();
    }

    /** Back closes what is open in the page first, and leaves the app only from its first screen. */
    private void handleBack() {
        if (offline) {
            finish();
            return;
        }
        // The page gets the first say: it closes an open task or returns to the first tab.
        web.evaluateJavascript("window.switchyardBack ? window.switchyardBack() : false", handled -> {
            if (!"true".equals(handled)) finish();
        });
    }

    private void showOffline() {
        offline = true;
        boolean night = isNight();
        String bg = night ? "#0e0e10" : "#f4f4f5", text = night ? "#ececef" : "#18181b", muted = night ? "#a3a3ad" : "#5d5d67";
        String ink = night ? "#ececef" : "#18181b", on = night ? "#141416" : "#ffffff", line = night ? "#2c2c33" : "#dedee3";
        String page = "<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'>"
            + "<style>body{margin:0;background:" + bg + ";color:" + text + ";font:16px/1.45 system-ui,sans-serif;padding:56px 24px}"
            + "h1{font-size:22px;margin:0 0 12px}p,li{color:" + muted + "}ul{padding-left:20px}li{margin:6px 0}code{color:" + text + "}"
            + "button{display:block;width:100%;height:50px;border-radius:12px;font:inherit;font-weight:600;margin-top:12px;border:1px solid " + line + ";background:transparent;color:" + text + "}"
            + "button.go{background:" + ink + ";color:" + on + ";border-color:" + ink + ";margin-top:28px}</style></head><body>"
            + "<h1>Can't reach your computer</h1><p>Switchyard on the phone shows what is happening on your computer, so it needs to reach it:</p>"
            + "<ul><li>Tailscale has to be switched on on this phone.</li><li>The computer has to be on and awake, with Switchyard running.</li>"
            + "<li>The phone page has to be turned on there (Settings, Phone).</li></ul>"
            + "<p>Looking for it at <code>" + android.text.TextUtils.htmlEncode(server()) + "</code></p>"
            + "<button class='go' onclick='SwitchyardApp.retry()'>Try again</button><button onclick='SwitchyardApp.changeServer()'>Change the address</button></body></html>";
        web.loadDataWithBaseURL(null, page, "text/html", "utf-8", null);
    }

    private void askServer() {
        EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setText(server().isEmpty() ? "http://" : server());
        int pad = (int) (20 * getResources().getDisplayMetrics().density);
        FrameLayout box = new FrameLayout(this);
        box.setPadding(pad, pad / 2, pad, 0);
        box.addView(input);
        new AlertDialog.Builder(this)
            .setTitle("Your computer's address")
            .setMessage("The address Switchyard shows on the computer under Settings, Phone. It starts with http:// and ends with a port, for example http://100.64.0.1:47617")
            .setView(box)
            .setPositiveButton("Connect", (dialog, which) -> {
                String value = input.getText().toString().trim().replaceAll("/+$", "");
                if (!value.startsWith("http://") && !value.startsWith("https://")) value = "http://" + value;
                prefs.edit().putString(KEY_SERVER, value).apply();
                open(null);
            })
            .setNegativeButton("Cancel", (dialog, which) -> {
                if (server().isEmpty()) finish();
            })
            .setCancelable(false)
            .show();
    }

    /**
     * What a page can ask the app to do. None of it reaches beyond the app: retrying and changing the
     * address change what the app shows, and fetching a newer app only opens the browser at the
     * chosen computer's own download address.
     */
    private class Bridge {
        /** This app's version as one number (1.2.3 is 10203), so the page can tell whether the computer has a newer one. */
        @JavascriptInterface
        public int version() {
            return BuildConfig.VERSION_CODE;
        }

        /** Hands the download of the newer app to the browser, which is allowed to install what it downloads. */
        @JavascriptInterface
        public void getUpdate() {
            runOnUiThread(() -> {
                try {
                    // Through a chooser that leaves this app out, since the app may itself open links to the computer.
                    Intent view = new Intent(Intent.ACTION_VIEW, Uri.parse(server() + "/app.apk"));
                    startActivity(Intent.createChooser(view, null).putExtra(Intent.EXTRA_EXCLUDE_COMPONENTS, new android.content.ComponentName[] { getComponentName() }));
                } catch (Exception e) {
                    android.widget.Toast.makeText(MainActivity.this, "No browser could be opened. Open " + server() + "/app.apk in one.", android.widget.Toast.LENGTH_LONG).show();
                }
            });
        }

        @JavascriptInterface
        public void retry() {
            runOnUiThread(() -> open(null));
        }

        @JavascriptInterface
        public void changeServer() {
            runOnUiThread(MainActivity.this::askServer);
        }
    }
}
