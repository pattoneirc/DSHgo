package com.dsh.remote;

import android.content.Context;
import android.content.SharedPreferences;

/** All user-facing options live here; SettingsActivity edits them, MainActivity applies them. */
public final class Prefs {

    public static final String SERVER_URL = "server_url";
    public static final String FONT_PCT = "font_pct";
    public static final String FULLSCREEN = "fullscreen";
    public static final String KEEP_SCREEN = "keep_screen";
    public static final String AUTO_SIDEBAR = "auto_sidebar";
    public static final String DESKTOP_UA = "desktop_ua";
    public static final String BACK_SUSPEND = "back_suspend";
    public static final String EXT_LINKS = "ext_links";
    public static final String AUTO_RECONNECT = "auto_reconnect";
    public static final String AUTO_LOAD = "auto_load";
    public static final String AUTO_DISCOVER = "auto_discover";
    public static final String DISCOVERED_URL = "discovered_url";
    public static final String TARGET_MODE = "target_mode";
    public static final String THEME = "theme";
    public static final String ORIENTATION = "orientation"; // smart|portrait|landscape|system
    public static final String SITES = "sites_json";        // [{name,url}...] multi-site aggregation
    public static final String ACTIVE_SITE = "active_site"; // index into sites; 0 = DSH workbench
    public static final String SITE_POPUP = "site_popup";   // site mini-window switch (off by default)
    public static final String TUNNEL_MODE = "tunnel_mode";  // builtin | external (user's own VPN)
    public static final String SERVERS = "servers_json";     // [{name,url}...] one per DSH machine
    public static final String ACTIVE_SERVER = "active_server";

    // Empty by default: rely on 万能抓取 (auto-discovery) after login, or set
    // your own workbench URL in 设置 → 目标服务器.
    public static final String DEFAULT_URL = "";

    private Prefs() {}

    public static SharedPreferences get(Context c) {
        return c.getSharedPreferences("dsh_prefs", Context.MODE_PRIVATE);
    }

    public static String serverUrl(Context c) {
        String v = get(c).getString(SERVER_URL, DEFAULT_URL);
        return (v == null || v.trim().isEmpty()) ? DEFAULT_URL : v.trim();
    }

    public static int fontPct(Context c) {
        return get(c).getInt(FONT_PCT, 100);
    }

    public static boolean get(Context c, String key, boolean def) {
        return get(c).getBoolean(key, def);
    }

    public static String hostOf(String url) {
        try {
            String host = new java.net.URI(url).getHost();
            return host == null ? "" : host;
        } catch (Exception e) {
            return url;
        }
    }

    /** auto mode: the discovered endpoint wins; manual mode: the stored URL. */
    public static String effectiveUrl(Context c) {
        SharedPreferences p = get(c);
        String mode = p.getString(TARGET_MODE, "auto");
        if ("manual".equals(mode)) return serverUrl(c);
        String found = p.getString(DISCOVERED_URL, "");
        return found.isEmpty() ? serverUrl(c) : found;
    }

    public static org.json.JSONArray getSites(Context c) {
        try {
            return new org.json.JSONArray(get(c).getString(SITES, "[]"));
        } catch (Exception e) {
            return new org.json.JSONArray();
        }
    }

    public static void saveSites(Context c, org.json.JSONArray arr) {
        get(c).edit().putString(SITES, arr.toString()).apply();
    }

    // ---------------------------------------------------------- servers

    /**
     * One entry per DSH machine: [{name,url}]. Empty means "single server": the
     * app then falls back to the classic 目标服务器 URL.
     */
    public static org.json.JSONArray getServers(Context c) {
        try {
            return new org.json.JSONArray(get(c).getString(SERVERS, "[]"));
        } catch (Exception e) {
            return new org.json.JSONArray();
        }
    }

    public static void saveServers(Context c, org.json.JSONArray arr) {
        get(c).edit().putString(SERVERS, arr.toString()).apply();
    }

    public static int activeServer(Context c) {
        int n = getServers(c).length();
        if (n == 0) return -1;
        int index = get(c).getInt(ACTIVE_SERVER, 0);
        return index < 0 || index >= n ? 0 : index;
    }

    public static String serverName(Context c, int index) {
        org.json.JSONArray arr = getServers(c);
        org.json.JSONObject o = arr.optJSONObject(index);
        if (o == null) return "";
        String name = o.optString("name", "");
        return name.isEmpty() ? hostOf(o.optString("url", "")) : name;
    }

    /** URL of the active entry in the server list, or "" when there is none. */
    public static String activeServerUrl(Context c) {
        int index = activeServer(c);
        if (index < 0) return "";
        org.json.JSONObject o = getServers(c).optJSONObject(index);
        return o == null ? "" : o.optString("url", "").trim();
    }

    /** The workbench URL the app should load right now. */
    public static String targetUrl(Context c) {
        String listed = activeServerUrl(c);
        return listed.isEmpty() ? effectiveUrl(c) : listed;
    }
}
