package dev.switchyard.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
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
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;

import java.util.ArrayList;
import java.util.List;

/**
 * Switchyard on the phone: a full-screen window onto the Switchyard that runs on the computer.
 * Everything it shows comes live from the computer over Tailscale, so there is nothing to keep
 * in sync. What lives here is only: which computer to talk to, the pairing cookie, a clear
 * message when the computer cannot be reached, and waking it when it sleeps (Wake). Because the page comes from the computer, the app
 * rarely needs replacing; when it does, the page says so and the browser fetches the new one.
 */
public class MainActivity extends Activity {
    private WebView web;
    private SharedPreferences prefs;
    /** True while the "cannot reach the computer" page is showing. Read by the bridge's thread too. */
    private volatile boolean offline;
    /** True once the computer's page has loaded, so a route can be handed to it without loading it again. */
    private boolean pageReady;
    private static final int ASK_NOTIFICATIONS = 1;
    private static final int PICK_PICTURES = 2;
    /** Where the page waits for the pictures being chosen; it has to be answered even when none are. */
    private ValueCallback<Uri[]> picking;
    /**
     * The address of the page showing now, as the main frame started loading it. The bridge's methods
     * are called on a thread of their own, where the WebView cannot be asked, so it is kept here.
     */
    private volatile String shownUrl = "";
    /** What the app's own pages (offline, refused, a problem) are loaded as. */
    private static final String OWN_PAGE = "about:blank";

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
        // window.open is caught (onCreateWindow below): it never opens a second window inside the app.
        settings.setSupportMultipleWindows(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(true);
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
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> answer, FileChooserParams wanted) {
                // Only the computer's own page may ask, and only for pictures.
                if (offline || server().isEmpty() || view.getUrl() == null || !computerOrigin(Uri.parse(view.getUrl()))) return false;
                if (picking != null) picking.onReceiveValue(null);
                picking = answer;
                // Android's own chooser: the app gets the pictures chosen there and no permission to see others.
                Intent choose = new Intent(Intent.ACTION_GET_CONTENT)
                    .addCategory(Intent.CATEGORY_OPENABLE)
                    .setType("image/*")
                    .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, wanted.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
                try {
                    startActivityForResult(choose, PICK_PICTURES);
                } catch (Exception e) {
                    // no app can choose pictures
                    picking = null;
                    return false;
                }
                return true;
            }

            /**
             * window.open, as the page uses it for a link, a picture or a report. No second window is
             * made inside the app, where any site would show with the app's bridge in it: the address
             * is caught before anything is fetched for it, then a page of the computer opens here (Back
             * returns) and any other web address in the browser. Only when the user tapped something.
             */
            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, android.os.Message resultMsg) {
                if (!isUserGesture || resultMsg == null || !(resultMsg.obj instanceof WebView.WebViewTransport)) return false;
                WebView catcher = new WebView(MainActivity.this);
                catcher.setWebViewClient(new WebViewClient() {
                    private boolean taken;

                    private void take(WebView w, Uri target) {
                        runOnUiThread(() -> {
                            if (taken) return;
                            taken = true;
                            w.stopLoading();
                            w.destroy();
                            openedFromPage(target);
                        });
                    }

                    @Override
                    public boolean shouldOverrideUrlLoading(WebView w, WebResourceRequest request) {
                        take(w, request.getUrl());
                        return true;
                    }

                    /** Nothing at all is fetched in the caught window: not the address, and never with the pairing cookie. */
                    @Override
                    public android.webkit.WebResourceResponse shouldInterceptRequest(WebView w, WebResourceRequest request) {
                        if (request.isForMainFrame()) take(w, request.getUrl());
                        return new android.webkit.WebResourceResponse("text/plain", "utf-8", 204, "Not loaded", null, new java.io.ByteArrayInputStream(new byte[0]));
                    }
                });
                ((WebView.WebViewTransport) resultMsg.obj).setWebView(catcher);
                resultMsg.sendToTarget();
                return true;
            }
        });
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri target = request.getUrl();
                // Only the computer's own pages open here, and only over a way the app may use; any other link goes to the browser.
                if (computerOrigin(target)) return !Net.allowed(target.toString());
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

            /**
             * Every request to the computer, the page's own calls included, is checked again as it
             * goes: Tailscale may have been switched off since the page loaded, and then the cookie
             * must not go out over the carrier's network. Every port and scheme of the computer's host
             * counts, since a cookie goes to all of them. Called off the main thread.
             */
            @Override
            public android.webkit.WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri target = request.getUrl();
                if (!computerHost(target)) return null;
                String problem = Net.problem(MainActivity.this, target.toString());
                if (problem == null) return null;
                if (request.isForMainFrame()) runOnUiThread(() -> showProblem(problem));
                return new android.webkit.WebResourceResponse("text/plain", "utf-8", 503, "Not sent", null, new java.io.ByteArrayInputStream(new byte[0]));
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) showOffline();
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                pageReady = false;
                // The app's own pages start as about:blank (or a data: address on some WebViews).
                shownUrl = url == null ? "" : url.startsWith("about:") || url.startsWith("data:") ? OWN_PAGE : url;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                CookieManager.getInstance().flush();
                pageReady = !offline && url != null && !server().isEmpty() && computerOrigin(Uri.parse(url));
                // The pairing page is where a pairing is made, not where one is known to hold.
                if (!pageReady || url.contains("/pair")) return;
                // The parts that run without this window (notifications, widgets) use the same pairing.
                if (Store.rememberCookie(MainActivity.this)) Sync.refreshSoon(MainActivity.this);
                if (Store.paired(MainActivity.this)) {
                    LiveService.start(MainActivity.this);
                    askForNotifications();
                    // Notes how to wake the computer, for the day it is asleep and cannot say.
                    Wake.rememberSoon(MainActivity.this, true);
                }
            }
        });

        Notifier.channels(this);
        RefreshJob.schedule(this);
        if (connect(getIntent())) return;
        if (server().isEmpty()) askServer();
        else open(getIntent());
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request != PICK_PICTURES || picking == null) return;
        ValueCallback<Uri[]> answer = picking;
        picking = null;
        List<Uri> chosen = new ArrayList<>();
        if (result == RESULT_OK && data != null) {
            ClipData several = data.getClipData();
            if (several != null) {
                for (int i = 0; i < several.getItemCount(); i++) shared(several.getItemAt(i).getUri(), chosen);
            } else {
                shared(data.getData(), chosen);
            }
        }
        answer.onReceiveValue(chosen.isEmpty() ? null : chosen.toArray(new Uri[0]));
    }

    /**
     * Takes a picture another app shares. A path to a file is refused, and so is anything of this
     * app's own: the app that was asked could otherwise name the pairing kept here.
     */
    private void shared(Uri picture, List<Uri> into) {
        if (picture == null || !"content".equals(picture.getScheme())) return;
        String from = picture.getAuthority();
        if (from == null || from.contains(getPackageName())) return;
        into.add(picture);
    }

    private boolean isNight() {
        return (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
    }

    /** The address of the computer, written the one way it is compared (Hosts.server). */
    private String server() {
        return Store.server(this);
    }

    /** True when this address is on the computer's host, whatever its port or scheme: the pairing cookie goes to every port of a host. */
    private boolean computerHost(Uri target) {
        String home = Uri.parse(server()).getHost();
        return home != null && !home.isEmpty() && target != null && target.getHost() != null && target.getHost().equalsIgnoreCase(home);
    }

    /** True when this address is the computer's own: its scheme, host and port, compared without regard to case or a written default port. */
    private boolean computerOrigin(Uri target) {
        if (target == null || !computerHost(target)) return false;
        Uri home = Uri.parse(server());
        return target.getScheme() != null && target.getScheme().equalsIgnoreCase(home.getScheme()) && port(target) == port(home);
    }

    /** A page of the computer, or any web address, that the page asked to open in a new window. */
    private void openedFromPage(Uri target) {
        if (target == null) return;
        if (computerOrigin(target)) {
            if (Net.allowed(target.toString())) load(target.toString());
            return;
        }
        String scheme = target.getScheme() == null ? "" : target.getScheme().toLowerCase();
        if (!scheme.equals("https") && !scheme.equals("http")) return;
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, target).addCategory(Intent.CATEGORY_BROWSABLE));
        } catch (Exception ignored) {
            // no app can open it
        }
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
        // Written the one way the app keeps it, so it compares equal to the address in use.
        final String value = asked == null ? null : Hosts.server(asked);
        if (value == null) return false;
        // Plain http outside Tailscale is not offered at all: the pairing would travel in the open.
        if (!Net.allowed(value)) {
            new AlertDialog.Builder(this)
                .setTitle("Can't connect to this address")
                .setMessage(value + "\n\n" + Net.REFUSED)
                .setPositiveButton("OK", (dialog, which) -> {
                    if (server().isEmpty()) askServer();
                    else open(null);
                })
                .setCancelable(false)
                .show();
            return true;
        }
        String code = link.getFragment();
        final String page = code != null && code.matches("[A-Za-z0-9-]{4,12}") ? "/pair#" + code : "/";
        if (value.equals(server())) {
            offline = false;
            load(value + page);
            return true;
        }
        String host = Uri.parse(value).getHost();
        String paired = server();
        // A link from anywhere can name another computer: say plainly that it is not the one this phone
        // is paired with, and that the pairing with that one ends.
        String message = paired.isEmpty()
            ? (Net.tailnet(host) ? value : value + "\n\nThis address is not on your Tailscale network. Connect only if you know this computer.")
            : "This link leads to a different computer than the one this phone is paired with.\n\nNew: " + value + "\nPaired now: " + paired
                + "\n\nConnect only if you made this link yourself, on your own computer. This phone then stops talking to the computer it is paired with now."
                + (Net.tailnet(host) ? "" : "\n\nThe new address is not on your Tailscale network.");
        new AlertDialog.Builder(this)
            .setTitle(paired.isEmpty() ? "Connect to this computer?" : "A different computer")
            .setMessage(message)
            .setPositiveButton(paired.isEmpty() ? "Connect" : "Switch computers", (dialog, which) -> {
                changeComputer(value);
                offline = false;
                load(value + page);
            })
            .setNegativeButton(paired.isEmpty() ? "Cancel" : "Keep the paired one", (dialog, which) -> {
                if (server().isEmpty()) askServer();
                else open(null);
            })
            .setCancelable(false)
            .show();
        return true;
    }

    /**
     * Loads a page of the computer, unless its address is one the app does not use (Net), or plain
     * http to Tailscale while Tailscale is off. Whether it is on is asked off the main thread, since a
     * .ts.net name has to be looked up.
     */
    private void load(String url) {
        if (!Net.allowed(url)) {
            showRefused();
            return;
        }
        android.content.Context app = getApplicationContext();
        new Thread(() -> {
            String problem = Net.problem(app, url);
            runOnUiThread(() -> {
                if (isDestroyed()) return;
                if (problem == null) {
                    // Known before the page's first script runs, which may come before onPageStarted.
                    shownUrl = url;
                    web.loadUrl(url);
                } else showProblem(problem);
            });
        }, "switchyard-check").start();
    }

    /** Opens the computer's page, or the page a link pointed at when it belongs to the computer. */
    private void open(Intent intent) {
        offline = false;
        Uri link = intent == null ? null : intent.getData();
        String route = routeOf(link);
        if (route != null) {
            load(server() + "/" + (route.isEmpty() ? "" : "#" + route));
            return;
        }
        boolean ours = link != null && !"switchyard".equals(link.getScheme()) && computerOrigin(link) && pageLink(link);
        load(ours ? link.toString() : server() + "/");
    }

    /**
     * True for a link from outside the app (another app, a web page) that may be opened as it is:
     * the computer's first page or its pairing page, with no query. Never a path under /api/: what
     * the computer serves there (a report, an answer) is not for another app to point the app at.
     */
    private static boolean pageLink(Uri link) {
        String path = link.getPath() == null ? "" : link.getPath();
        return link.getQuery() == null && (path.isEmpty() || path.equals("/") || path.equals("/pair"));
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (connect(intent)) return;
        String route = routeOf(intent.getData());
        if (route != null && !server().isEmpty()) {
            // switchyard://open/<route>: a widget or a notification asks for a page of its own.
            go(route);
            return;
        }
        // switchyard://open only brings the app to the front; what it shows is already current.
        if (intent.getData() != null && !"switchyard".equals(intent.getData().getScheme())) open(intent);
        else if (offline && !server().isEmpty()) open(null);
    }

    /** The page a switchyard://open/<route> link asks for ("" for the first page), or null for any other link. */
    private static String routeOf(Uri link) {
        if (link == null || !"switchyard".equals(link.getScheme()) || !"open".equals(link.getHost())) return null;
        String path = link.getPath() == null ? "" : link.getPath().replaceAll("^/+|/+$", "");
        return path.matches("[A-Za-z0-9/:._-]*") ? path : "";
    }

    /** Shows a page of the app: in place when the page is up, otherwise by loading it there. */
    private void go(String route) {
        if (route.isEmpty() && pageReady) return;
        if (pageReady && !offline) {
            web.evaluateJavascript("window.switchyardGo ? window.switchyardGo(" + org.json.JSONObject.quote(route) + ") : false", handled -> {
                if (!"true".equals(handled)) load(server() + "/#" + route);
            });
        } else {
            offline = false;
            load(server() + "/" + (route.isEmpty() ? "" : "#" + route));
        }
    }

    /** Asks once for notifications, the first time the app is paired; the page has a button for later. */
    private void askForNotifications() {
        if (android.os.Build.VERSION.SDK_INT < 33) return;
        if (checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) == android.content.pm.PackageManager.PERMISSION_GRANTED) {
            askForBackground();
            return;
        }
        if (Store.firstTime(this, "notifications")) requestPermissions(new String[] { android.Manifest.permission.POST_NOTIFICATIONS }, ASK_NOTIFICATIONS);
    }

    /** Asks once to be left out of battery optimisation, without which Android closes the connection when the phone idles. */
    private void askForBackground() {
        if (!Store.live(this) || ignoresBattery() || !Store.firstTime(this, "battery")) return;
        openBatterySettings();
    }

    private boolean ignoresBattery() {
        android.os.PowerManager power = getSystemService(android.os.PowerManager.class);
        return power != null && power.isIgnoringBatteryOptimizations(getPackageName());
    }

    /**
     * Asks Android to leave the app out of battery optimisation. The Play build may not ask directly
     * (Google Play allows that only to a few kinds of app); it opens the list where the user decides.
     */
    private void openBatterySettings() {
        try {
            if (BuildConfig.STORE) startActivity(new Intent(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
            else startActivity(new Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getPackageName())));
        } catch (Exception e) {
            try {
                startActivity(new Intent(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
            } catch (Exception ignored) {
                // no settings screen for it on this phone
            }
        }
    }

    private void openNotificationSettings() {
        try {
            startActivity(new Intent(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, getPackageName()));
        } catch (Exception ignored) {
            // no settings screen for it on this phone
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (requestCode != ASK_NOTIFICATIONS) return;
        if (results.length > 0 && results[0] == android.content.pm.PackageManager.PERMISSION_GRANTED) askForBackground();
        redrawPage();
    }

    /** The page shows the phone's settings; after they change, it draws them again. */
    private void redrawPage() {
        if (pageReady) web.evaluateJavascript("typeof render === 'function' && render(true)", null);
    }

    @Override
    protected void onResume() {
        super.onResume();
        // Coming back to the app is the natural moment to try again: Tailscale may be on now.
        if (offline && !server().isEmpty()) open(null);
        LiveService.start(this);
        redrawPage();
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
        // A page of the computer opened from the page (a report): Back returns to the page.
        if (web.canGoBack() && reportShowing()) {
            web.goBack();
            return;
        }
        // The page gets the first say: it closes an open task or returns to the first tab.
        web.evaluateJavascript("window.switchyardBack ? window.switchyardBack() : false", handled -> {
            if (!"true".equals(handled)) finish();
        });
    }

    /** The app's own page, in the colours of the computer's, around this body. */
    private String ownPage(String body) {
        boolean night = isNight();
        String bg = night ? "#0e0e10" : "#f4f4f5", text = night ? "#ececef" : "#18181b", muted = night ? "#a3a3ad" : "#5d5d67";
        String ink = night ? "#ececef" : "#18181b", on = night ? "#141416" : "#ffffff", line = night ? "#2c2c33" : "#dedee3";
        return "<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'>"
            + "<style>body{margin:0;background:" + bg + ";color:" + text + ";font:16px/1.45 system-ui,sans-serif;padding:56px 24px}"
            + "h1{font-size:22px;margin:0 0 12px}p,li{color:" + muted + "}ul{padding-left:20px}li{margin:6px 0}code{color:" + text + "}"
            + "button{display:block;width:100%;height:50px;border-radius:12px;font:inherit;font-weight:600;margin-top:12px;border:1px solid " + line + ";background:transparent;color:" + text + "}"
            + "button.go{background:" + ink + ";color:" + on + ";border-color:" + ink + ";margin-top:28px}button:disabled{opacity:.5}"
            + "#wake{color:" + text + ";white-space:pre-line;min-height:1.45em;margin-top:20px}</style></head><body>"
            + body + "</body></html>";
    }

    /** Shows one of the app's own pages. Until it starts, the bridge already treats what shows as the app's own. */
    private void showOwn(String page) {
        shownUrl = OWN_PAGE;
        web.loadDataWithBaseURL(null, page, "text/html", "utf-8", null);
    }

    /**
     * True when the page showing is the computer's own page: its scheme, host and port, and not one
     * of the files its API serves (a task's report), which hold what agents wrote and get nothing of
     * the bridge.
     */
    private boolean computerShowing() {
        if (server().isEmpty() || offline) return false;
        Uri shown = Uri.parse(shownUrl);
        return computerOrigin(shown) && !underApi(shown);
    }

    /** True when a file of the computer's API shows (a report opened from the page). */
    private boolean reportShowing() {
        Uri shown = Uri.parse(shownUrl);
        return !offline && computerOrigin(shown) && underApi(shown);
    }

    private static boolean underApi(Uri uri) {
        String path = uri.getPath() == null ? "" : uri.getPath().toLowerCase();
        return path.startsWith("/api/") || path.equals("/api");
    }

    private static int port(Uri uri) {
        if (uri.getPort() != -1) return uri.getPort();
        return "https".equalsIgnoreCase(uri.getScheme()) ? 443 : 80;
    }

    /** True when one of the app's own pages shows (offline, refused, a problem): they offer Try again, Wake and Change the address. */
    private boolean ownPageShowing() {
        return offline && OWN_PAGE.equals(shownUrl);
    }

    /** Said instead of loading an address the app does not use: plain http outside Tailscale. */
    private void showRefused() {
        offline = true;
        String page = ownPage("<h1>This address is not allowed</h1><p>" + android.text.TextUtils.htmlEncode(Net.REFUSED) + "</p>"
            + "<p><code>" + android.text.TextUtils.htmlEncode(server()) + "</code></p>"
            + "<button class='go' onclick='SwitchyardApp.changeServer()'>Change the address</button>");
        showOwn(page);
    }

    /**
     * Said instead of loading the computer's page when nothing may be sent there now: Tailscale is off
     * or leaves this app out, Android holds the app's network back, or the address is not Tailscale's.
     */
    private void showProblem(String problem) {
        offline = true;
        String title = Net.TAILSCALE_OFF.equals(problem) ? "Tailscale is off on this phone"
            : Net.OTHER_VPN.equals(problem) ? "Another VPN is on"
            : Net.TAILSCALE_SKIPS_APP.equals(problem) ? "Tailscale leaves Switchyard out"
            : Net.networkProblem(problem) ? "No network for Switchyard right now"
            : "Not connecting to this address";
        String page = ownPage("<h1>" + title + "</h1><p>" + android.text.TextUtils.htmlEncode(problem) + "</p>"
            + "<p>Switchyard sends this phone's pairing only through Tailscale, which keeps it private on the way.</p>"
            + "<p><code>" + android.text.TextUtils.htmlEncode(server()) + "</code></p>"
            + "<button class='go' onclick='SwitchyardApp.retry()'>Try again</button>"
            + "<button onclick='SwitchyardApp.changeServer()'>Change the address</button>");
        showOwn(page);
    }

    private void showOffline() {
        offline = true;
        boolean wakeable = Wake.known(this);
        String page = ownPage("<h1>Can't reach your computer</h1><p>Switchyard on the phone shows what is happening on your computer, so it needs to reach it:</p>"
            + "<ul><li>Tailscale has to be switched on on this phone.</li><li>The computer has to be on and awake, with Switchyard running.</li>"
            + "<li>The phone page has to be turned on there (Settings, Phone).</li></ul>"
            + "<p>Looking for it at <code>" + android.text.TextUtils.htmlEncode(server()) + "</code></p>"
            // Asleep is the usual reason. Waking it comes first when the phone knows how.
            + (wakeable ? "<p id='wake' role='status' aria-live='polite'></p><button class='go' id='wakeup' onclick='SwitchyardApp.wake()'>Wake your computer</button><button onclick='SwitchyardApp.retry()'>Try again</button>"
                : "<button class='go' onclick='SwitchyardApp.retry()'>Try again</button>")
            + "<button onclick='SwitchyardApp.changeServer()'>Change the address</button>"
            + "<script>function say(t,busy){document.getElementById('wake').textContent=t;document.getElementById('wakeup').disabled=busy}</script>");
        showOwn(page);
    }

    /** Another computer: what was known about the last one no longer applies. */
    private void changeComputer(String value) {
        if (value.equals(server())) return;
        LiveService.stop(this);
        SharedPreferences.Editor edit = prefs.edit();
        Store.setServer(edit, value);
        edit.remove("cookie").remove("key").remove("glance").remove("glanceAt").remove("seq").remove("unpaired").remove("wake").remove("wakeAt").apply();
        Widgets.updateAll(this);
    }

    /** Wakes the computer from the "can't reach" page, saying there how it goes, and opens its page once it answers. */
    private void startWaking() {
        Wake.Progress progress = (text, finished, awake) -> runOnUiThread(() -> {
            if (!offline) return;
            web.evaluateJavascript("typeof say === 'function' && say(" + org.json.JSONObject.quote(text) + "," + !finished + ")", null);
            if (awake) open(null);
        });
        if (!Wake.start(this, progress)) progress.update("Already waking your computer. This takes up to two minutes.", true, false);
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
                String typed = input.getText().toString().trim();
                if (!typed.contains("://")) typed = "http://" + typed;
                // Kept the one way it is compared everywhere: lower-case host, no default port, no slash at the end.
                String value = Hosts.server(typed);
                if (value == null || !Net.allowed(value)) {
                    android.widget.Toast.makeText(this, Net.REFUSED, android.widget.Toast.LENGTH_LONG).show();
                    askServer();
                    return;
                }
                changeComputer(value);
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
     *
     * Android puts the bridge into every page the WebView shows, whatever its origin, so each method
     * first checks who is showing: the computer's own page (scheme, host and port of the address the
     * user chose) for what concerns the phone, the app's own pages for Try again, Wake and Change the
     * address. Any other page gets nothing. (WebViewCompat.addWebMessageListener would say the origin
     * of each call, but needs androidx.webkit; the app has no dependencies, and the WebView never
     * shows another site's page anyway: links elsewhere go to the browser.)
     */
    private class Bridge {
        /** This app's version as one number (1.2.3 is 10203), so the page can tell whether the computer has a newer one. */
        @JavascriptInterface
        public int version() {
            if (!computerShowing()) return 0;
            return BuildConfig.VERSION_CODE;
        }

        /** This installation's own name, sent when pairing, so pairing again replaces this phone's old pairing on the computer. */
        @JavascriptInterface
        public String device() {
            if (!computerShowing()) return "";
            return Store.device(MainActivity.this);
        }

        /**
         * The pairing's second key, handed over by the computer's pairing page once it paired: the
         * app's own calls (notifications, widgets) send it with the cookie, as the page does.
         */
        @JavascriptInterface
        public void paired(String key) {
            if (!computerShowing() || key == null || !key.matches("[A-Za-z0-9_-]{20,200}")) return;
            Store.setKey(MainActivity.this, key);
        }

        /** Tells the page that a picture field opens the chooser here; apps before 0.17 ignored it. */
        @JavascriptInterface
        public boolean picksFiles() {
            if (!computerShowing()) return false;
            return true;
        }

        /** True for the Play build, which Google Play updates: the page then offers no newer app from the computer. */
        @JavascriptInterface
        public boolean store() {
            return computerShowing() && BuildConfig.STORE;
        }

        /**
         * Hands the download of the newer app to the browser, which is allowed to install what it
         * downloads. The Play build never fetches an app from the computer: it opens its store page.
         */
        @JavascriptInterface
        public void getUpdate() {
            if (!computerShowing()) return;
            if (BuildConfig.STORE) {
                runOnUiThread(() -> {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=" + getPackageName())));
                    } catch (Exception e) {
                        // no store on this phone
                    }
                });
                return;
            }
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
            if (!(ownPageShowing() || computerShowing())) return;
            runOnUiThread(() -> open(null));
        }

        /** Wakes the computer, from the page shown while it cannot be reached. */
        @JavascriptInterface
        public void wake() {
            if (!ownPageShowing()) return;
            runOnUiThread(MainActivity.this::startWaking);
        }

        @JavascriptInterface
        public void changeServer() {
            if (!ownPageShowing()) return;
            runOnUiThread(MainActivity.this::askServer);
        }

        /** How notifications and the live connection stand on this phone, for the page's "This phone" section. */
        @JavascriptInterface
        public String phone() {
            if (!computerShowing()) return "{}";
            try {
                android.appwidget.AppWidgetManager widgets = android.appwidget.AppWidgetManager.getInstance(MainActivity.this);
                return new org.json.JSONObject()
                    .put("notifications", Notifier.enabled(MainActivity.this))
                    .put("live", Store.live(MainActivity.this))
                    .put("connected", LiveService.connected)
                    .put("battery", ignoresBattery())
                    .put("widgets", Widgets.count(MainActivity.this))
                    .put("canPin", widgets != null && widgets.isRequestPinAppWidgetSupported())
                    .toString();
            } catch (Exception e) {
                return "{}";
            }
        }

        @JavascriptInterface
        public void allowNotifications() {
            if (!computerShowing()) return;
            runOnUiThread(() -> {
                boolean granted = android.os.Build.VERSION.SDK_INT < 33 || checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) == android.content.pm.PackageManager.PERMISSION_GRANTED;
                // Android asks only twice; after that, and when they are off in settings, the settings are the way.
                if (!granted && (Store.firstTime(MainActivity.this, "notifications") || shouldShowRequestPermissionRationale(android.Manifest.permission.POST_NOTIFICATIONS)))
                    requestPermissions(new String[] { android.Manifest.permission.POST_NOTIFICATIONS }, ASK_NOTIFICATIONS);
                else openNotificationSettings();
            });
        }

        @JavascriptInterface
        public void setLive(boolean on) {
            if (!computerShowing()) return;
            runOnUiThread(() -> {
                Store.setLive(MainActivity.this, on);
                if (on) {
                    LiveService.start(MainActivity.this);
                    if (!ignoresBattery()) openBatterySettings();
                } else {
                    LiveService.stop(MainActivity.this);
                    Sync.refreshSoon(MainActivity.this);
                }
            });
        }

        @JavascriptInterface
        public void batterySettings() {
            if (!computerShowing()) return;
            runOnUiThread(MainActivity.this::openBatterySettings);
        }

        @JavascriptInterface
        public void pinWidget(String kind) {
            if (!computerShowing()) return;
            runOnUiThread(() -> {
                if (!Widgets.pin(MainActivity.this))
                    android.widget.Toast.makeText(MainActivity.this, "Touch and hold the home screen, then Widgets, Switchyard.", android.widget.Toast.LENGTH_LONG).show();
            });
        }
    }
}
