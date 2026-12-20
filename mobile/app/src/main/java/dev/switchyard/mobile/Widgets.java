package dev.switchyard.mobile;

import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.os.Bundle;

/**
 * The home screen widgets. Each kind comes in several sizes, listed separately in the widget picker
 * so the size can be chosen there; every one can be resized afterwards and redraws for its new size.
 * What they show is the last glance at the computer (Store), drawn by Render.
 */
public final class Widgets {
    private Widgets() {}

    enum Family { OVERVIEW, NEEDS, WORKING, LIMITS, TODAY, ACTIONS, PLANS, SCHEDULES, RECENT }

    /** A widget of one kind. The system creates one per listed size; they differ only in their starting size. */
    public abstract static class Base extends AppWidgetProvider {
        abstract Family family();

        @Override
        public void onUpdate(Context context, AppWidgetManager manager, int[] ids) {
            for (int id : ids) draw(context, manager, id, family());
            // A widget just placed, or the half-hourly update: make sure what it shows is fresh.
            RefreshJob.schedule(context);
            if (!LiveService.connected && System.currentTimeMillis() - Store.glanceAt(context) > 60_000) Sync.refreshSoon(context);
        }

        @Override
        public void onAppWidgetOptionsChanged(Context context, AppWidgetManager manager, int id, Bundle options) {
            draw(context, manager, id, family());
        }

        @Override
        public void onEnabled(Context context) {
            RefreshJob.schedule(context);
            Sync.refreshSoon(context);
        }
    }

    public static class OverviewTile extends Base { Family family() { return Family.OVERVIEW; } }
    public static class OverviewWide extends Base { Family family() { return Family.OVERVIEW; } }
    public static class Overview extends Base { Family family() { return Family.OVERVIEW; } }
    public static class OverviewLarge extends Base { Family family() { return Family.OVERVIEW; } }
    public static class Needs extends Base { Family family() { return Family.NEEDS; } }
    public static class NeedsWide extends Base { Family family() { return Family.NEEDS; } }
    public static class NeedsLarge extends Base { Family family() { return Family.NEEDS; } }
    public static class Working extends Base { Family family() { return Family.WORKING; } }
    public static class WorkingWide extends Base { Family family() { return Family.WORKING; } }
    public static class WorkingLarge extends Base { Family family() { return Family.WORKING; } }
    public static class LimitsTile extends Base { Family family() { return Family.LIMITS; } }
    public static class LimitsWide extends Base { Family family() { return Family.LIMITS; } }
    public static class Limits extends Base { Family family() { return Family.LIMITS; } }
    public static class LimitsLarge extends Base { Family family() { return Family.LIMITS; } }
    public static class TodayWide extends Base { Family family() { return Family.TODAY; } }
    public static class Today extends Base { Family family() { return Family.TODAY; } }
    public static class TodayLarge extends Base { Family family() { return Family.TODAY; } }
    public static class ActionsTile extends Base { Family family() { return Family.ACTIONS; } }
    public static class ActionsWide extends Base { Family family() { return Family.ACTIONS; } }
    public static class ActionsBar extends Base { Family family() { return Family.ACTIONS; } }
    public static class Actions extends Base { Family family() { return Family.ACTIONS; } }
    public static class Plans extends Base { Family family() { return Family.PLANS; } }
    public static class PlansWide extends Base { Family family() { return Family.PLANS; } }
    public static class PlansLarge extends Base { Family family() { return Family.PLANS; } }
    public static class Schedules extends Base { Family family() { return Family.SCHEDULES; } }
    public static class SchedulesWide extends Base { Family family() { return Family.SCHEDULES; } }
    public static class Recent extends Base { Family family() { return Family.RECENT; } }
    public static class RecentWide extends Base { Family family() { return Family.RECENT; } }
    public static class RecentLarge extends Base { Family family() { return Family.RECENT; } }

    /** Every listed widget and what it shows. */
    private static final Object[][] ALL = {
        { OverviewTile.class, Family.OVERVIEW }, { OverviewWide.class, Family.OVERVIEW }, { Overview.class, Family.OVERVIEW }, { OverviewLarge.class, Family.OVERVIEW },
        { Needs.class, Family.NEEDS }, { NeedsWide.class, Family.NEEDS }, { NeedsLarge.class, Family.NEEDS },
        { Working.class, Family.WORKING }, { WorkingWide.class, Family.WORKING }, { WorkingLarge.class, Family.WORKING },
        { LimitsTile.class, Family.LIMITS }, { LimitsWide.class, Family.LIMITS }, { Limits.class, Family.LIMITS }, { LimitsLarge.class, Family.LIMITS },
        { TodayWide.class, Family.TODAY }, { Today.class, Family.TODAY }, { TodayLarge.class, Family.TODAY },
        { ActionsTile.class, Family.ACTIONS }, { ActionsWide.class, Family.ACTIONS }, { ActionsBar.class, Family.ACTIONS }, { Actions.class, Family.ACTIONS },
        { Plans.class, Family.PLANS }, { PlansWide.class, Family.PLANS }, { PlansLarge.class, Family.PLANS },
        { Schedules.class, Family.SCHEDULES }, { SchedulesWide.class, Family.SCHEDULES },
        { Recent.class, Family.RECENT }, { RecentWide.class, Family.RECENT }, { RecentLarge.class, Family.RECENT },
    };

    private static void draw(Context c, AppWidgetManager manager, int id, Family family) {
        try {
            manager.updateAppWidget(id, Render.views(c, family, manager.getAppWidgetOptions(id)));
        } catch (Exception e) {
            // one widget that cannot be drawn must not stop the others
        }
    }

    /** Redraws every widget on the home screen from the last glance. Any thread. */
    static void updateAll(Context context) {
        Context c = context.getApplicationContext();
        AppWidgetManager manager = AppWidgetManager.getInstance(c);
        if (manager == null) return;
        for (Object[] entry : ALL) {
            for (int id : manager.getAppWidgetIds(new ComponentName(c, (Class<?>) entry[0]))) draw(c, manager, id, (Family) entry[1]);
        }
    }

    /** How many widgets are on the home screen. */
    static int count(Context c) {
        AppWidgetManager manager = AppWidgetManager.getInstance(c);
        int n = 0;
        if (manager != null) for (Object[] entry : ALL) n += manager.getAppWidgetIds(new ComponentName(c, (Class<?>) entry[0])).length;
        return n;
    }

    /** Asks the launcher to place a widget (the overview, 2 by 2). */
    static boolean pin(Context c) {
        AppWidgetManager manager = AppWidgetManager.getInstance(c);
        return manager != null && manager.isRequestPinAppWidgetSupported() && manager.requestPinAppWidget(new ComponentName(c, Overview.class), null, null);
    }
}
