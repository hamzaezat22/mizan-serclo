import os
p = 'api/index.js'
raw = open(p, 'rb').read()
bom = raw.startswith(b'\xef\xbb\xbf')
t = raw.decode('utf-8-sig')
crlf = '\r\n' in t
t = t.replace('\r\n', '\n')

anchor = '        <div id="tab-archive" class="tab-content">'
pages = '''        <div id="tab-settlements" class="tab-content">
            <div class="pg-head"><button type="button" class="back-btn" onclick="switchTab('tab-dash')">\u25b8 \u0627\u0644\u0631\u0626\u064a\u0633\u064a\u0629</button><h3>\u2696\ufe0f \u0627\u0644\u062a\u0633\u0648\u064a\u0627\u062a \u0648\u0627\u0644\u0645\u0642\u0627\u0635\u0629 \u0648\u0623\u0639\u0645\u0627\u0631 \u0627\u0644\u062f\u064a\u0648\u0646</h3></div>
            <div class="card">
                <button type="button" class="btn" onclick="loadSettlements()">\u062a\u062d\u062f\u064a\u062b</button>
                <div id="stState" style="margin-top:8px;font-size:13px;color:#666">\u0639\u0631\u0636 \u0641\u0642\u0637 \u2014 \u0627\u0644\u062a\u0646\u0641\u064a\u0630 \u0645\u0646 \u0627\u0644\u0643\u0645\u0628\u064a\u0648\u062a\u0631.</div>
                <div id="stBody" style="margin-top:8px"></div>
            </div>
        </div>

        <div id="tab-settings" class="tab-content">
            <div class="pg-head"><button type="button" class="back-btn" onclick="switchTab('tab-dash')">\u25b8 \u0627\u0644\u0631\u0626\u064a\u0633\u064a\u0629</button><h3>\u2699\ufe0f \u0644\u0648\u062d\u0629 \u0627\u0644\u0625\u0639\u062f\u0627\u062f\u0627\u062a</h3></div>
            <div class="card">
                <button type="button" class="btn" onclick="loadSettingsSummary()">\u062a\u062d\u062f\u064a\u062b</button>
                <div id="setState" style="margin-top:8px;font-size:13px;color:#666">\u0639\u0631\u0636 \u0641\u0642\u0637 \u2014 \u0627\u0644\u062a\u0639\u062f\u064a\u0644 \u0645\u0646 \u0627\u0644\u0643\u0645\u0628\u064a\u0648\u062a\u0631.</div>
                <div id="setBody" style="margin-top:8px"></div>
            </div>
        </div>

        <div id="tab-ai" class="tab-content">
            <div class="pg-head"><button type="button" class="back-btn" onclick="switchTab('tab-dash')">\u25b8 \u0627\u0644\u0631\u0626\u064a\u0633\u064a\u0629</button><h3>\U0001f916 \u0627\u0633\u062a\u0648\u062f\u064a\u0648 \u0627\u0644\u0630\u0643\u0627\u0621 \u0627\u0644\u0627\u0635\u0637\u0646\u0627\u0639\u064a</h3></div>
            <div class="card">
                <button type="button" class="btn" onclick="loadAiStatus()">\u062a\u062d\u062f\u064a\u062b</button>
                <div id="aiState" style="margin-top:8px;font-size:13px;color:#666">\u0639\u0631\u0636 \u0641\u0642\u0637 \u2014 \u0627\u0644\u062a\u062f\u0631\u064a\u0628 \u0645\u0646 \u0627\u0644\u0643\u0645\u0628\u064a\u0648\u062a\u0631.</div>
                <div id="aiBody" style="margin-top:8px"></div>
            </div>
        </div>

        <div id="tab-dashprofits" class="tab-content">
            <div class="pg-head"><button type="button" class="back-btn" onclick="switchTab('tab-dash')">\u25b8 \u0627\u0644\u0631\u0626\u064a\u0633\u064a\u0629</button><h3>\U0001f4c8 \u0623\u0631\u0628\u0627\u062d \u0644\u0648\u062d\u0629 \u0627\u0644\u0645\u0639\u0644\u0648\u0645\u0627\u062a</h3></div>
            <div class="card">
                <button type="button" class="btn" onclick="loadDashboardProfits()">\u062a\u062d\u062f\u064a\u062b</button>
                <div id="dpState" style="margin-top:8px;font-size:13px;color:#666">\u0623\u0631\u0642\u0627\u0645 \u0627\u0644\u0643\u0645\u0628\u064a\u0648\u062a\u0631 \u0627\u0644\u0631\u0633\u0645\u064a\u0629.</div>
                <div id="dpBody" style="margin-top:8px"></div>
            </div>
        </div>

        <div id="tab-postingrules" class="tab-content">
            <div class="pg-head"><button type="button" class="back-btn" onclick="switchTab('tab-dash')">\u25b8 \u0627\u0644\u0631\u0626\u064a\u0633\u064a\u0629</button><h3>\U0001f9e9 \u0642\u0648\u0627\u0639\u062f \u0627\u0644\u062a\u0631\u062d\u064a\u0644</h3></div>
            <div class="card">
                <button type="button" class="btn" onclick="loadPostingRules()">\u062a\u062d\u062f\u064a\u062b</button>
                <div id="prState" style="margin-top:8px;font-size:13px;color:#666">\u0639\u0631\u0636 \u0641\u0642\u0637 \u2014 \u0627\u0644\u062a\u0639\u062f\u064a\u0644 \u0645\u0646 \u0627\u0644\u0643\u0645\u0628\u064a\u0648\u062a\u0631.</div>
                <div id="prBody" style="margin-top:8px"></div>
            </div>
        </div>

'''
assert t.count(anchor) == 1, 'archive anchor'
t = t.replace(anchor, pages + anchor)

anchor2 = '    async function loadShiftHistory() {'
js = open('/tmp/pages_js.txt', encoding='utf-8').read()
assert t.count(anchor2) == 1, 'shift anchor'
t = t.replace(anchor2, js + anchor2)

if crlf:
    t = t.replace('\n', '\r\n')
d = t.encode('utf-8')
d = (b'\xef\xbb\xbf' + d) if bom else d
open(p + '.tmp', 'wb').write(d)
os.replace(p + '.tmp', p)
print('pages added')
