package dev.switchyard.mobile;

import android.app.Activity;
import android.appwidget.AppWidgetHost;
import android.appwidget.AppWidgetHostView;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProviderInfo;
import android.graphics.Color;
import android.os.Bundle;
import android.util.SizeF;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import java.util.ArrayList;

/**
 * Every widget, drawn at the size of the home screen cells it asks for (about 92 by 110 dp a cell,
 * as on a Galaxy S26 Ultra with a 4 by 5 grid). Needs: adb shell appwidget grantbind --package dev.switchyard.mobile
 * Start with: adb shell am start -n dev.switchyard.mobile/.WidgetGallery [--es only Limits] [--ef scale 1.0]
 */
public class WidgetGallery extends Activity {
    private AppWidgetHost host;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        String only = getIntent().getStringExtra("only");
        float scale = getIntent().getFloatExtra("scale", 1f);
        float density = getResources().getDisplayMetrics().density;
        host = new AppWidgetHost(this, 4711);
        host.deleteHost();
        host.startListening();
        AppWidgetManager manager = AppWidgetManager.getInstance(this);
        LinearLayout list = new LinearLayout(this);
        list.setOrientation(LinearLayout.VERTICAL);
        int pad = (int) (12 * density);
        list.setPadding(pad, pad * 4, pad, pad * 4);
        list.setBackgroundColor(Color.rgb(0x5A, 0x6B, 0x7D));
        for (AppWidgetProviderInfo info : manager.getInstalledProvidersForPackage(getPackageName(), null)) {
            String name = info.provider.getShortClassName();
            if (only != null && !name.contains(only)) continue;
            float w = info.targetCellWidth * 92 * scale, h = info.targetCellHeight * 110 * scale;
            int id = host.allocateAppWidgetId();
            Bundle options = new Bundle();
            ArrayList<SizeF> sizes = new ArrayList<>();
            sizes.add(new SizeF(w, h));
            options.putParcelableArrayList(AppWidgetManager.OPTION_APPWIDGET_SIZES, sizes);
            options.putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, (int) w);
            options.putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH, (int) w);
            options.putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, (int) h);
            options.putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, (int) h);
            if (!manager.bindAppWidgetIdIfAllowed(id, info.provider, options)) {
                TextView no = new TextView(this);
                no.setText("Not allowed to bind widgets: adb shell appwidget grantbind --package " + getPackageName());
                no.setTextColor(Color.WHITE);
                list.addView(no);
                break;
            }
            TextView label = new TextView(this);
            label.setText(name.replace(".Widgets$", "") + "  " + info.targetCellWidth + "×" + info.targetCellHeight);
            label.setTextColor(Color.WHITE);
            label.setPadding(0, pad, 0, pad / 3);
            list.addView(label);
            AppWidgetHostView view = host.createView(this, id, info);
            view.setAppWidget(id, info);
            // A launcher hands the widget all of its cells; the host's own default padding would shrink it.
            view.setPadding(0, 0, 0, 0);
            list.addView(view, new LinearLayout.LayoutParams((int) (w * density), (int) (h * density)));
        }
        ScrollView scroll = new ScrollView(this);
        scroll.addView(list);
        setContentView(scroll);
        Widgets.updateAll(this);
    }

    @Override
    protected void onDestroy() {
        host.stopListening();
        host.deleteHost();
        super.onDestroy();
    }
}
