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
import java.util.concurrent.atomic.AtomicReference;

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
}
