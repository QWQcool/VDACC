package com.vdacc.app;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.os.SystemClock;
import android.test.InstrumentationTestCase;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebView;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONObject;

/** 产品页用真实引擎报告能力，用固定搜索结果验证表单与渲染，无需账号或网络。 */
@SuppressWarnings("deprecation")
public class LocalUiTest extends InstrumentationTestCase {
    private WebView findWeb(View view) {
        if (view instanceof WebView) return (WebView) view;
        if (view instanceof ViewGroup) {
            ViewGroup group = (ViewGroup) view;
            for (int i = 0; i < group.getChildCount(); i++) {
                WebView found = findWeb(group.getChildAt(i));
                if (found != null) return found;
            }
        }
        return null;
    }

    private String evaluate(Activity activity, String script) throws Exception {
        AtomicReference<String> value = new AtomicReference<>();
        CountDownLatch reply = new CountDownLatch(1);
        getInstrumentation().runOnMainSync(() -> {
            WebView web = findWeb(activity.getWindow().getDecorView());
            if (web == null) { reply.countDown(); return; }
            web.evaluateJavascript(script, result -> { value.set(result); reply.countDown(); });
        });
        assertTrue(reply.await(5, TimeUnit.SECONDS));
        return value.get();
    }

    private void waitFor(Activity activity, String condition) throws Exception {
        long until = SystemClock.elapsedRealtime() + 10000;
        do {
            if ("true".equals(evaluate(activity, condition))) return;
            SystemClock.sleep(80);
        } while (SystemClock.elapsedRealtime() < until);
        fail(condition);
    }

    private Activity openProductPage() {
        Context ctx = getInstrumentation().getTargetContext();
        assertTrue(ctx.getPackageName().contains(".testing"));
        Intent launch = new Intent(ctx, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        return getInstrumentation().startActivitySync(launch);
    }

    public void testSearchFromProductPage() throws Exception {
        Activity activity = openProductPage();
        try {
            waitFor(activity, "!!document.querySelector('[data-testid=toggle-search]')");
            evaluate(activity, "document.querySelector('[data-testid=toggle-search]').click()");
            waitFor(activity, "!!document.querySelector('[data-testid=search-query]')");
            assertEquals("true", evaluate(activity, "document.querySelector('.music-query select').options.length === 5"));
            evaluate(activity, "VDACC_ENGINE.searchAny=async ({query, platform})=>({ok:true,page:1,groups:["
                    + "{platform,tracks:[{id:'local-fixture',title:query,url:'#'}]}]});"
                    + "const input=document.querySelector('[data-testid=search-query]');"
                    + "input.value='VDACC local fixture';input.dispatchEvent(new Event('input',{bubbles:true}));"
                    + "const site=document.querySelector('.music-query select');site.value='netease';"
                    + "site.dispatchEvent(new Event('change',{bubbles:true}));");
            waitFor(activity, "document.querySelector('[data-testid=search]').disabled === false");
            evaluate(activity, "document.querySelector('[data-testid=search]').click()");
            waitFor(activity, "document.querySelector('.music-row a')?.textContent === 'VDACC local fixture'");
        } finally {
            getInstrumentation().runOnMainSync(activity::finish);
        }
    }

    public void testRetryCancelledQueuedJob() throws Exception {
        Activity activity = openProductPage();
        try {
            waitFor(activity, "!!document.querySelector('[data-testid=toggle-search]')");
            evaluate(activity, """
                    (async () => {
                      const engine = window.VDACC_ENGINE;
                      const originalDownload = engine.downloadAny, originalNotify = engine.notifyDone;
                      const prefix = 'vdacc-test-' + Date.now() + '-';
                      const calls = [], ids = [];
                      let releaseA;
                      const gate = new Promise(resolve => { releaseA = resolve; });
                      const api = async (route, method = 'GET', body = {}) => {
                        const {data} = await VDACC_API.request('local', route, {method, body});
                        if (!data.ok) throw Error(route + ' ' + JSON.stringify(data.error));
                        return data;
                      };
                      const submit = async label => (await api('/api/jobs', 'POST', {url: prefix + label})).job.id;
                      try {
                        engine.downloadAny = async (url, ...args) => {
                          if (!url.startsWith(prefix)) return originalDownload(url, ...args);
                          const label = url.slice(prefix.length);
                          calls.push(label);
                          if (label === 'A') await gate;
                          return {path: url, bytes: 1};
                        };
                        engine.notifyDone = (name, path) => path.startsWith(prefix)
                          ? Promise.resolve(true) : originalNotify(name, path);
                        ids.push(await submit('A'), await submit('B'));
                        await api('/api/jobs/' + ids[1] + '/cancel', 'POST');
                        ids.push((await api('/api/jobs/' + ids[1] + '/retry', 'POST')).job.id);
                        ids.push(await submit('C'));
                        releaseA();
                        await new Promise(resolve => setTimeout(resolve, 0));
                        const {jobs} = await api('/api/jobs');
                        const states = ids.map(id => jobs.find(job => job.id === id).status);
                        return calls.join(',') + '/' + states.join(',');
                      } finally {
                        releaseA();
                        engine.downloadAny = originalDownload;
                        engine.notifyDone = originalNotify;
                        for (const id of ids) await api('/api/jobs/' + id, 'DELETE');
                      }
                    })().then(value => window.__queueResult = value, err => window.__queueResult = String(err));
                    """);
            waitFor(activity, "typeof window.__queueResult === 'string'");
            assertEquals("\"A,B,C/done,cancelled,done,done\"", evaluate(activity, "window.__queueResult"));
        } finally {
            getInstrumentation().runOnMainSync(activity::finish);
        }
    }

    public void testSelfTestAndDesktopOnlyCapabilitiesHidden() throws Exception {
        Activity activity = openProductPage();
        try {
            waitFor(activity, "!!document.querySelector('[data-testid=toggle-search]') && !!window.VDACC_ENGINE && !!window.VDACC_API");
            evaluate(activity, """
                    (async () => {
                      const st = await window.VDACC_ENGINE.selfTest();
                      const healthRes = await window.VDACC_API.request('local', '/api/health');
                      const caps = (healthRes && healthRes.data && healthRes.data.capabilities) || {};
                      window.__selfTestObj = {
                        ok: !!st.ok,
                        passed: Number(st.passed || 0),
                        total: Number(st.total || 0),
                        bridge: !!st.bridge,
                        desktopCapsHidden: !caps.library && !caps.watchlist && !caps.clip && !caps.bilingualSubtitles && !caps.markdownExport,
                        desktopTabsHidden: !document.querySelector('[data-testid=nav-library]') && !document.querySelector('[data-testid=nav-watchlist]')
                      };
                    })().catch(err => {
                      window.__selfTestObj = { ok: false, passed: 0, total: 0, bridge: false, error: String(err) };
                    });
                    """);
            waitFor(activity, "!!window.__selfTestObj");
            JSONObject obj = new JSONObject(evaluate(activity, "window.__selfTestObj"));
            assertTrue("selfTest failed: " + obj.toString(), obj.optBoolean("ok"));
            assertTrue("expected passed >= 79, got " + obj.optInt("passed"), obj.optInt("passed") >= 79);
            assertEquals(obj.optInt("total"), obj.optInt("passed"));
            assertTrue("native crypto bridge failed: " + obj.toString(), obj.optBoolean("bridge"));
            assertTrue("desktop-only capabilities leaked: " + obj.toString(), obj.optBoolean("desktopCapsHidden"));
            assertTrue("desktop-only tabs visible on mobile: " + obj.toString(), obj.optBoolean("desktopTabsHidden"));
        } finally {
            getInstrumentation().runOnMainSync(activity::finish);
        }
    }

    public void testSystemShareIntentPopulatesUrl() throws Exception {
        Context ctx = getInstrumentation().getTargetContext();
        assertTrue(ctx.getPackageName().contains(".testing"));
        Intent share = new Intent(Intent.ACTION_SEND)
                .setClass(ctx, MainActivity.class)
                .setType("text/plain")
                .putExtra(Intent.EXTRA_TEXT, "分享回归 https://www.bilibili.com/video/BV1d8411e7LV/")
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        Activity activity = getInstrumentation().startActivitySync(share);
        try {
            waitFor(activity, "location.search.includes('BV1d8411e7LV') && !!document.querySelector('input')");
            String shared = evaluate(activity, "new URLSearchParams(location.search).get('url') || ''");
            assertTrue("unexpected url param: " + shared, shared.contains("BV1d8411e7LV"));
        } finally {
            getInstrumentation().runOnMainSync(activity::finish);
        }
    }

    public void testRemoteModeDisablesFileAccess() throws Exception {
        Context ctx = getInstrumentation().getTargetContext();
        assertTrue(ctx.getPackageName().contains(".testing"));
        Intent remote = new Intent(ctx, MainActivity.class)
                .putExtra("url", "http://127.0.0.1:1/")
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        Activity activity = getInstrumentation().startActivitySync(remote);
        try {
            AtomicBoolean found = new AtomicBoolean(false);
            AtomicBoolean fileAccess = new AtomicBoolean(true);
            getInstrumentation().runOnMainSync(() -> {
                WebView web = findWeb(activity.getWindow().getDecorView());
                if (web != null) {
                    found.set(true);
                    fileAccess.set(web.getSettings().getAllowFileAccess());
                }
            });
            assertTrue("WebView not found in remote mode", found.get());
            assertFalse("remote mode must disable allowFileAccess", fileAccess.get());
        } finally {
            getInstrumentation().runOnMainSync(activity::finish);
        }
    }
}
