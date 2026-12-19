# End-to-end test of this app in headless Chromium (Python Playwright). Development only: the page itself
# loads no library and never loads this file.
# Run:  pip install playwright && playwright install chromium
#       python3 tests/e2e.py . /tmp/out            (serves this folder on localhost)
#       python3 tests/e2e.py . /tmp/out https://toukoursin.github.io/script-wars-logstream/   (tests the live site)
# Prints a JSON report; "errors" lists every console error/warning and page error seen.
import sys, json, subprocess, time, os
from playwright.sync_api import sync_playwright
root, out = sys.argv[1], sys.argv[2]
os.makedirs(out, exist_ok=True)
url = sys.argv[3] if len(sys.argv) > 3 else None
srv = None
if not url:
    srv = subprocess.Popen([sys.executable, '-m', 'http.server', '8704', '-d', root], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1); url = 'http://127.0.0.1:8704/'
errs = []; res = {}; maxnodes = [0]
def log(*a): print(*a, flush=True)
with sync_playwright() as p:
    b = p.chromium.launch()
    pg = b.new_page(viewport={'width': 1440, 'height': 900})
    pg.set_default_timeout(10000)
    pg.on('console', lambda m: errs.append(m.type + ': ' + m.text) if m.type in ('error', 'warning') else None)
    pg.on('pageerror', lambda e: errs.append('pageerror: ' + str(e)))
    # watch the DOM-node contract continuously from inside the page
    pg.add_init_script("window.__max = 0; const mo = () => { window.__max = Math.max(window.__max, document.querySelectorAll('.log-row').length); requestAnimationFrame(mo); }; requestAnimationFrame(mo);")
    t0 = time.time(); pg.goto(url)
    pg.wait_for_function("window.LogStream && LogStream.logs.length >= 50000")
    res['load_s'] = round(time.time() - t0, 2)
    pg.wait_for_timeout(3000)
    n1 = pg.evaluate("LogStream.logs.length"); pg.wait_for_timeout(2000); n2 = pg.evaluate("LogStream.logs.length")
    res['rate_per_s'] = (n2 - n1) / 2
    res['pinned_at_bottom'] = pg.evaluate("(() => { const v = document.getElementById('viewport'); return [LogStream.pinned, Math.round(v.scrollHeight - v.clientHeight - v.scrollTop)]; })()")
    res['last_row_is_newest'] = pg.evaluate("(() => { const rows=[...document.querySelectorAll('.log-row:not([hidden])')]; const v=document.getElementById('viewport').getBoundingClientRect(); const vis=rows.filter(r=>{const b=r.getBoundingClientRect(); return b.top>=v.top-1 && b.bottom<=v.bottom+1}); return vis.length ? vis[vis.length-1].title === LogStream.logs[LogStream.filtered[LogStream.filtered.length-1]].message : null })()")
    pg.screenshot(path=out + '/l1-live.png')
    # user scrolls up -> auto-scroll pauses at once
    pg.hover('#viewport'); pg.mouse.wheel(0, -1500); pg.wait_for_timeout(300)
    st1 = pg.evaluate("document.getElementById('viewport').scrollTop"); pg.wait_for_timeout(1500)
    st2 = pg.evaluate("document.getElementById('viewport').scrollTop")
    res['unpinned'] = [pg.evaluate("LogStream.pinned"), st1 == st2, pg.is_visible('#jumpBtn'), pg.inner_text('#jumpBtn')]
    pg.screenshot(path=out + '/l2-paused.png')
    # fast scroll around
    for y in [0, 400000, 800000, 200000, 1100000]:
        pg.evaluate("document.getElementById('viewport').scrollTop = %d" % y); pg.wait_for_timeout(60)
    res['top_row_matches_scroll'] = pg.evaluate("(() => { const v=document.getElementById('viewport'); const f=Math.floor(v.scrollTop/LogStream.ROW_H); const rows=[...document.querySelectorAll('.log-row:not([hidden])')]; const vr=v.getBoundingClientRect(); const first=rows.find(r=>r.getBoundingClientRect().bottom>vr.top+1); return first.title === LogStream.logs[LogStream.filtered[f]].message })()")
    pg.click('#jumpBtn'); pg.wait_for_timeout(500)
    res['jump_latest'] = [pg.evaluate("LogStream.pinned"), pg.is_visible('#jumpBtn')]
    # filter: errors only
    for lv in ['INFO', 'WARN', 'DEBUG']: pg.click('.lvl[data-level="%s"]' % lv)
    pg.wait_for_timeout(300)
    res['only_errors'] = pg.evaluate("[...document.querySelectorAll('.log-row:not([hidden])')].every(r => r.dataset.level === 'ERROR')")
    res['filtered_count'] = pg.evaluate("[LogStream.filtered.length, LogStream.logs.filter(l=>l.level==='ERROR').length]")
    # search
    pg.fill('#q', 'declined'); pg.wait_for_timeout(300)
    res['match_text'] = pg.inner_text('#matchCount')
    pg.click('#nextBtn'); pg.wait_for_timeout(200); pg.click('#nextBtn'); pg.wait_for_timeout(200)
    res['next_ok'] = pg.evaluate("(() => { const cur=document.querySelector('.log-row.current'); if(!cur) return 'no current row'; const v=document.getElementById('viewport').getBoundingClientRect(); const b=cur.getBoundingClientRect(); const fpos=LogStream.matches[LogStream.current]; return [b.top>=v.top && b.bottom<=v.bottom, cur.title===LogStream.logs[LogStream.filtered[fpos]].message, /declined/i.test(cur.title), !!cur.querySelector('mark')] })()")
    res['count_after_next'] = pg.inner_text('#matchCount')
    pg.screenshot(path=out + '/l3-search.png')
    pg.click('#prevBtn'); pg.wait_for_timeout(200); pg.click('#prevBtn'); pg.click('#prevBtn'); pg.wait_for_timeout(200)
    res['prev_wraps'] = pg.inner_text('#matchCount')
    # back to all levels, search a term, next lands on the right row with filters
    for lv in ['INFO', 'WARN', 'DEBUG']: pg.click('.lvl[data-level="%s"]' % lv)
    pg.fill('#q', 'payments'); pg.wait_for_timeout(300)
    pg.click('.lvl[data-level="INFO"]'); pg.wait_for_timeout(200)
    pg.click('#nextBtn'); pg.wait_for_timeout(200)
    res['next_with_filter'] = pg.evaluate("(() => { const cur=document.querySelector('.log-row.current'); return cur ? [cur.dataset.level !== 'INFO', /payments/i.test(cur.textContent)] : 'none' })()")
    pg.click('.lvl[data-level="INFO"]')
    # regex
    pg.click('#rxBtn'); pg.fill('#q', '5\\d\\d for (GET|POST)'); pg.wait_for_timeout(300)
    res['regex_count'] = pg.inner_text('#matchCount')
    pg.fill('#q', 'pi_[0-9a-f]+ declined'); pg.press('#q', 'Enter'); pg.wait_for_timeout(400)
    res['regex_enter_jumps'] = pg.inner_text('#matchCount')
    pg.fill('#q', '(unclosed'); pg.wait_for_timeout(300)
    res['regex_error'] = pg.is_visible('#rxError') and pg.inner_text('#rxError')
    t0 = time.time(); pg.fill('#q', '(\\w+\\s?)+$x'); pg.wait_for_timeout(2200)
    res['redos'] = [round(time.time() - t0, 1), pg.is_visible('#rxError') and pg.inner_text('#rxError'), pg.evaluate("1+1")]
    pg.fill('#q', 'db-pr[o]xy'); pg.wait_for_timeout(600); pg.click('#nextBtn'); pg.wait_for_timeout(200)
    res['service_highlight'] = pg.evaluate("(() => { const c = document.querySelector('.log-row.current'); return c ? c.querySelectorAll('.s mark').length : 'none' })()")
    pg.click('#rxBtn'); pg.fill('#q', 'onerror'); pg.wait_for_timeout(300); pg.click('#nextBtn'); pg.wait_for_timeout(200)
    res['xss_safe'] = pg.evaluate("[document.querySelectorAll('.log-row img, .log-row script').length, !!document.querySelector('.log-row.current') && document.querySelector('.log-row.current').textContent.includes('<img')]")
    pg.fill('#q', '')
    for lv in ['INFO', 'WARN', 'ERROR', 'DEBUG']: pg.click('.lvl[data-level="%s"]' % lv)
    pg.wait_for_timeout(300)
    res['jump_hidden_when_empty'] = [pg.is_visible('#jumpBtn'), pg.is_visible('#empty'), pg.inner_text('#sNodes')]
    for lv in ['INFO', 'WARN', 'ERROR', 'DEBUG']: pg.click('.lvl[data-level="%s"]' % lv)
    pg.wait_for_timeout(300)
    # filters all off then on: should not jump to the oldest log
    pg.hover('#viewport'); pg.mouse.wheel(0, -2000); pg.wait_for_timeout(300)
    top_before = pg.evaluate("document.getElementById('viewport').scrollTop")
    for lv in ['INFO', 'WARN', 'ERROR', 'DEBUG']: pg.click('.lvl[data-level="%s"]' % lv)
    for lv in ['INFO', 'WARN', 'ERROR', 'DEBUG']: pg.click('.lvl[data-level="%s"]' % lv)
    pg.wait_for_timeout(300)
    res['filters_off_on_keeps_place'] = [round(top_before), round(pg.evaluate("document.getElementById('viewport').scrollTop"))]
    # wheel back to the bottom while streaming: re-pins
    pg.hover('#viewport')
    for _ in range(60):
        pg.mouse.wheel(0, 900); pg.wait_for_timeout(60)
        if pg.evaluate("LogStream.pinned"): break
    pg.wait_for_timeout(500)
    res['repin_by_wheel'] = [pg.evaluate("LogStream.pinned"), pg.is_visible('#jumpBtn'), pg.evaluate("(() => { const v = document.getElementById('viewport'); return [Math.round(v.scrollTop), Math.round(v.scrollHeight - v.clientHeight), LogStream.filtered.length * LogStream.ROW_H - v.clientHeight, document.elementFromPoint(innerWidth/2, v.getBoundingClientRect().top + 100).className]; })()")]
    # one small wheel notch up from the live tail must pause (and stay paused)
    pg.click('#jumpBtn') if pg.is_visible('#jumpBtn') else None
    pg.wait_for_timeout(1200)
    smalls = []
    for d in (-100, -120):
        pg.hover('#viewport'); pg.mouse.wheel(0, d); pg.wait_for_timeout(1200)
        smalls.append([pg.evaluate("LogStream.pinned"), pg.is_visible('#jumpBtn')])
        pg.click('#jumpBtn') if pg.is_visible('#jumpBtn') else None
        pg.wait_for_timeout(1000)
    res['small_wheel_up_pauses'] = smalls
    # End key re-pins while streaming
    pg.hover('#viewport'); pg.mouse.wheel(0, -3000); pg.wait_for_timeout(400)
    pg.focus('#viewport'); pg.keyboard.press('End'); pg.wait_for_timeout(800)
    res['repin_by_end'] = [pg.evaluate("LogStream.pinned"), pg.is_visible('#jumpBtn')]
    # pause/resume
    pg.click('#pauseBtn'); a = pg.evaluate("LogStream.logs.length"); pg.wait_for_timeout(1200); b2 = pg.evaluate("LogStream.logs.length")
    res['paused_no_growth'] = a == b2
    pg.click('#pauseBtn'); pg.wait_for_timeout(1200)
    res['resumed_growth'] = pg.evaluate("LogStream.logs.length") > b2
    # zoom out to 25%
    pg.set_viewport_size({'width': 1440 * 4, 'height': 900 * 4}); pg.wait_for_timeout(800)
    pg.evaluate("document.getElementById('viewport').scrollTop = 5000"); pg.wait_for_timeout(300)
    res['zoomed_nodes'] = pg.evaluate("document.querySelectorAll('.log-row').length")
    res['zoom_gap'] = pg.evaluate("(() => { const v=document.getElementById('viewport'); const rows=[...document.querySelectorAll('.log-row:not([hidden])')]; const last=rows[rows.length-1].getBoundingClientRect(); return last.bottom >= v.getBoundingClientRect().bottom - 2 })()")
    pg.set_viewport_size({'width': 1440, 'height': 900})
    res['max_nodes_ever'] = pg.evaluate("window.__max")
    res['heap_mb'] = pg.evaluate("performance.memory ? Math.round(performance.memory.usedJSHeapSize/1e6) : null")
    m = b.new_page(viewport={'width': 390, 'height': 844})
    m.on('console', lambda x: errs.append('m ' + x.type + ': ' + x.text) if x.type in ('error', 'warning') else None)
    m.goto(url); m.wait_for_function("window.LogStream && LogStream.logs.length >= 50000"); m.wait_for_timeout(800)
    res['mobile_overflow'] = m.evaluate("document.documentElement.scrollWidth > innerWidth + 1")
    m.screenshot(path=out + '/l4-mobile.png')
    b.close()
if srv: srv.terminate()
res['errors'] = errs
json.dump(res, open(out + '/result.json', 'w'), indent=1)
print(json.dumps(res, indent=1))
