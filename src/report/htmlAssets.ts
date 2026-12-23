/**
 * The morning report's stylesheet and script, inlined into the one HTML file. No web fonts, no CDN,
 * no request of any kind: system font stacks only, and the script reads the embedded JSON.
 */

export const REPORT_CSS = String.raw`
:root{color-scheme:dark;
--bg:#0a0e1a;--panel:#121a2e;--line:#223052;--ink:#e8ecf6;--muted:#8b97b5;--accent:#ffb454;--accent-ink:#ffb454;
--steady:#7fd6a8;--flicker:#ff6b6b;--ghost:#9aa7c7;--code-bg:#0d1424;--add-bg:rgba(127,214,168,.12);--del-bg:rgba(255,107,107,.13);--shade:rgba(5,7,14,.5);
--serif:"Iowan Old Style","Palatino Linotype",Georgia,serif;
--sans:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
--mono:ui-monospace,"SF Mono",Menlo,Consolas,"Liberation Mono",monospace;
--s1:8px;--s2:16px;--s3:24px;--s4:32px;--s5:48px;--s6:64px}
[data-theme=morning]{color-scheme:light;
--bg:#fbf6ee;--panel:#f4ede1;--line:#ddd2bf;--ink:#1d2433;--muted:#545d70;--accent:#c2570c;--accent-ink:#9c4409;
--steady:#1d6b45;--flicker:#b42318;--ghost:#4f5b78;--code-bg:#f7f1e6;--add-bg:rgba(29,107,69,.1);--del-bg:rgba(180,35,24,.08);--shade:rgba(5,7,14,.42)}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.65 var(--sans);text-rendering:optimizeLegibility}
.wrap{max-width:1080px;margin:0 auto;padding:0 var(--s3)}
a{color:var(--accent-ink);text-underline-offset:3px}
code,.mono{font-family:var(--mono);font-size:.9em}
:focus-visible{outline:2px solid var(--accent);outline-offset:3px;border-radius:3px}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
.skip{position:absolute;left:var(--s2);top:-48px;background:var(--panel);color:var(--ink);padding:var(--s1) var(--s2);border:1px solid var(--line);z-index:9}
.skip:focus{top:var(--s2)}
button{font:inherit;color:inherit}

/* masthead */
.masthead{padding:var(--s6) 0 var(--s5);border-bottom:1px solid var(--line)}
.mast-top{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:var(--s2)}
.kicker{font-family:var(--serif);font-variant-caps:all-small-caps;letter-spacing:.14em;font-size:19px;color:var(--accent-ink);margin:0}
.theme-toggle{display:inline-flex;align-items:center;gap:var(--s1);font-size:14px;color:var(--muted)}
.theme-toggle button{background:none;border:0;padding:4px 2px;cursor:pointer;color:var(--muted);border-bottom:1px solid transparent}
.theme-toggle button[aria-pressed=true]{color:var(--ink);border-bottom-color:var(--accent)}
.meta{display:flex;flex-wrap:wrap;gap:var(--s1) var(--s3);margin:var(--s2) 0 0;padding:0;list-style:none;font-family:var(--mono);font-size:13px;color:var(--muted)}
.meta b{font-weight:400;color:var(--ink)}
.headline{font-family:var(--serif);font-weight:400;font-size:clamp(30px,5.2vw,54px);line-height:1.16;letter-spacing:-.01em;margin:var(--s4) 0 var(--s3);max-width:24ch;text-wrap:balance}
.fig{font-style:normal;font-weight:600;color:var(--accent);font-variant-numeric:lining-nums}
.disclosure{margin:0;padding-left:var(--s2);border-left:2px solid var(--accent);color:var(--muted);font-size:14px;max-width:72ch}
.status-note{margin:var(--s2) 0 0;font-size:14px;color:var(--flicker)}

/* sections */
section{padding-top:var(--s6)}
.sec-head{display:flex;align-items:baseline;gap:var(--s2);margin:0 0 var(--s3);border-bottom:1px solid var(--line);padding-bottom:var(--s1)}
.sec-head h2{font-family:var(--serif);font-weight:400;font-size:30px;line-height:1.2;margin:0}
.sec-num{font-family:var(--serif);font-variant-caps:all-small-caps;letter-spacing:.12em;color:var(--muted);font-size:16px;min-width:2.5ch}
.sec-note{color:var(--muted);font-size:14px;margin:calc(-1 * var(--s2)) 0 var(--s3)}
.empty{font-family:var(--serif);font-size:20px;font-style:italic;color:var(--muted);margin:var(--s2) 0}

/* the watch */
.watch{position:relative;margin-top:var(--s5)}
.bar{position:relative;height:56px;border-radius:4px;background:linear-gradient(90deg,#141a45 0%,#2a2163 30%,#5a2d6e 50%,#9a3f3a 72%,#d98b4a 88%,#f4d99a 100%);box-shadow:inset 0 0 0 1px rgba(255,255,255,.06)}
.span-quiet{position:absolute;top:0;bottom:0;background:var(--shade)}
.span-dead{position:absolute;top:0;bottom:0;background:repeating-linear-gradient(135deg,rgba(5,7,14,.85) 0 5px,rgba(5,7,14,.55) 5px 10px)}
.lane{position:relative;height:24px;margin-top:6px}
.lane-label{position:absolute;top:0;font-size:12px;line-height:24px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;border-top:1px dotted var(--muted);padding-top:1px}
.tick{position:absolute;top:50%;width:24px;height:24px;margin:-12px 0 0 -12px;padding:0;border:0;background:none;cursor:pointer;display:grid;place-items:center;border-radius:50%}
.tick:focus-visible{outline-offset:1px}
.g{display:inline-block;flex:none}
.g-finding{width:8px;height:8px;border-radius:50%;background:#ff6b6b;box-shadow:0 0 0 2px rgba(5,7,14,.75)}
.g-fix{width:12px;height:12px;border-radius:50%;background:#ffd38a;box-shadow:0 0 0 2px rgba(5,7,14,.75),0 0 10px 3px rgba(255,180,84,.75)}
.g-needs{width:10px;height:10px;transform:rotate(45deg);border:2px solid #ff6b6b;background:rgba(5,7,14,.75)}
.g-ghost{width:12px;height:12px;border-radius:50%;border:2px dashed #c9d2ea;background:rgba(5,7,14,.55)}
.g-crash{width:4px;height:44px;background:#ff6b6b;box-shadow:0 0 0 1px rgba(5,7,14,.8)}
.g-resume{width:7px;height:60px;border-left:2px solid #f3f5fb;border-right:2px solid #f3f5fb;transform:skewX(-14deg);background:rgba(5,7,14,.85)}
.g-system{width:8px;height:8px;border:1.5px solid var(--muted);background:var(--bg)}
.g-attempt{width:8px;height:8px;border-radius:50%;border:1.5px solid var(--muted);background:var(--bg)}
.g-start,.g-stop{width:10px;height:2px;background:var(--muted)}
.resume-label{position:absolute;top:-22px;font-size:11px;letter-spacing:.06em;color:var(--muted);transform:translateX(-50%);white-space:nowrap}
.tip{position:absolute;bottom:calc(100% + 12px);transform:translateX(-50%);background:var(--panel);color:var(--ink);border:1px solid var(--line);border-radius:4px;padding:var(--s1) 12px;font-size:13px;line-height:1.45;max-width:340px;width:max-content;z-index:5;pointer-events:none;box-shadow:0 6px 24px rgba(0,0,0,.35)}
.tip.edge-l{transform:none}.tip.edge-r{transform:translateX(-100%)}
.tip code{word-break:break-word}
.bar-ends{display:flex;justify-content:space-between;gap:var(--s2);margin-top:var(--s1);font-family:var(--mono);font-size:12px;color:var(--muted)}
.marks{margin:var(--s2) 0 0;font-size:14px}
.marks .mono{color:var(--ink)}
.legend{display:flex;flex-wrap:wrap;gap:var(--s1) var(--s3);list-style:none;padding:0;margin:var(--s3) 0 0;font-size:13px;color:var(--muted)}
.legend li{display:flex;align-items:center;gap:var(--s1)}
.legend .g-crash{height:16px}.legend .g-resume{height:18px}
.legend .swatch{width:22px;height:12px;border-radius:2px}
.swatch-quiet{background:linear-gradient(90deg,#2a2163,#5a2d6e);box-shadow:inset 0 0 0 20px var(--shade)}
.swatch-dead{background:repeating-linear-gradient(135deg,#05070e 0 4px,#3b3f55 4px 8px)}

/* needs you */
.needs{list-style:none;margin:0;padding:0;counter-reset:need}
.needs>li{display:grid;grid-template-columns:48px 1fr;gap:0 var(--s2);padding:var(--s3) 0;border-top:1px solid var(--line);counter-increment:need}
.needs>li:first-child{border-top:0;padding-top:0}
.needs>li::before{content:counter(need);font-family:var(--serif);font-size:34px;line-height:1;color:var(--accent)}
.need-title{font-family:var(--serif);font-size:21px;line-height:1.3;margin:0 0 4px}
.need-test{margin:0 0 var(--s1)}
.need-reason{margin:0 0 var(--s1);color:var(--ink)}
.need-reason code{word-break:break-word}
.need-next{margin:0 0 var(--s1);color:var(--muted)}
.need-next strong{color:var(--ink);font-weight:600}
.cmd{display:flex;align-items:stretch;gap:var(--s1);flex-wrap:wrap;margin-top:var(--s1)}
.cmd code{flex:1 1 280px;background:var(--code-bg);border:1px solid var(--line);border-radius:4px;padding:6px 10px;overflow-x:auto;white-space:pre;font-size:13px}
.copy{background:none;border:1px solid var(--line);border-radius:4px;padding:4px 12px;font-size:13px;cursor:pointer;color:var(--ink)}
.copy:hover{border-color:var(--accent)}

/* badges and labels */
.badge{display:inline-flex;align-items:center;gap:6px;border:1px solid currentColor;border-radius:3px;padding:0 7px;font-size:12px;letter-spacing:.03em;line-height:20px;white-space:nowrap;vertical-align:1px}
.b-fixed{color:var(--steady)}.b-needs{color:var(--flicker)}.b-ghost{color:var(--ghost);border-style:dashed}.b-wait{color:var(--muted)}
.lamp{width:8px;height:8px;border-radius:50%;background:currentColor;display:inline-block}
.lamp.flicker{animation:flicker 2.6s infinite steps(1,end)}
.lamp.steady{box-shadow:0 0 6px currentColor}
.planted{display:inline-block;font-size:11.5px;letter-spacing:.04em;color:var(--muted);border:1px dotted var(--muted);border-radius:3px;padding:0 6px;line-height:18px;margin-left:6px;white-space:nowrap;vertical-align:1px}
code.test{color:var(--ink);word-break:break-word}
@keyframes flicker{0%{opacity:1}7%{opacity:.25}10%{opacity:1}46%{opacity:.85}49%{opacity:.2}52%{opacity:1}}
.g-finding.tickmark{animation:flicker 3.1s infinite steps(1,end)}

/* logbook */
.chips{display:flex;flex-wrap:wrap;gap:var(--s1);margin:0 0 var(--s3)}
.chips button{background:none;border:1px solid var(--line);border-radius:999px;padding:4px 14px;font-size:14px;cursor:pointer;color:var(--muted)}
.chips button[aria-pressed=true]{color:var(--ink);border-color:var(--accent);background:var(--panel)}
.chips .n{font-family:var(--mono);font-size:12px;margin-left:6px}
.log{list-style:none;margin:0;padding:0;position:relative}
.log::before{content:"";position:absolute;left:87px;top:6px;bottom:6px;width:1px;background:var(--line)}
.entry{display:grid;grid-template-columns:72px 32px minmax(0,1fr);align-items:start;padding:6px 0}
.entry .rt{font-family:var(--mono);font-size:12.5px;color:var(--muted);text-align:right;line-height:26px}
.entry .rail{display:grid;place-items:center;height:26px;position:relative;z-index:1}
.entry .rail .g{background-color:var(--bg)}
.entry .rail .g-finding{background:#ff6b6b}.entry .rail .g-fix{background:#ffd38a}
.entry .rail .g-crash{height:14px;width:3px;background:var(--flicker)}
.entry .rail .g-resume{height:16px;width:6px;border-color:var(--ink)}
.entry .rail .g-ghost{border-color:var(--ghost)}
.entry .body p{margin:0;line-height:26px}
.entry .body{min-width:0}
.case-link{font-size:13px;margin-left:6px;white-space:nowrap}
.expander{background:none;border:0;padding:2px 0;margin-top:2px;cursor:pointer;color:var(--accent-ink);font-size:14px;display:inline-flex;align-items:center;gap:6px}
.expander .chev{display:inline-block;transition:transform .15s}
.expander[aria-expanded=true] .chev{transform:rotate(90deg)}
.case{background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:var(--s3);margin:var(--s1) 0 var(--s2)}
.case.ghosted{border-style:dashed;border-color:var(--ghost)}
.case-head{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s1);margin-bottom:var(--s2)}
.case dl,.ghost-card dl{display:grid;grid-template-columns:minmax(150px,max-content) minmax(0,1fr);gap:6px var(--s3);margin:var(--s2) 0}
.case dt,.ghost-card dt{color:var(--muted);font-size:13px;letter-spacing:.02em;line-height:24px}
.case dd,.ghost-card dd{margin:0;line-height:24px;min-width:0;overflow-wrap:anywhere}
.nr{color:var(--muted);font-style:italic}
.meter{display:grid;gap:6px;margin:var(--s2) 0;max-width:560px}
.meter-row{display:grid;grid-template-columns:56px minmax(80px,1fr) auto;align-items:center;gap:var(--s2);font-size:13px}
.meter-label{color:var(--muted)}
.meter-bar{height:6px;background:var(--line);border-radius:3px;overflow:hidden}
.meter-fill{display:block;height:100%}
.meter-fill.before{background:var(--flicker)}.meter-fill.after{background:var(--steady)}
.meter-count{font-family:var(--mono);font-size:12.5px}
.hyp{margin:var(--s2) 0;padding:var(--s1) var(--s2);border-left:2px solid var(--line);color:var(--ink)}
.hyp-label{display:block;color:var(--muted);font-size:13px;margin-bottom:4px}
.hyp p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
.attempts{margin:var(--s1) 0 var(--s2);padding-left:20px;font-size:14px}
.attempts li{margin:4px 0}
.attempts code{word-break:break-word}
.diff-block{margin-top:var(--s2)}
.diff-meta{font-size:13px;color:var(--muted);margin:0 0 var(--s1)}
pre.diff{margin:0;background:var(--code-bg);border:1px solid var(--line);border-radius:4px;padding:var(--s1) 0;overflow:auto;max-height:520px;font:12.5px/1.55 var(--mono)}
pre.diff code{display:block;font-size:inherit;min-width:max-content}
pre.diff .l{display:block;padding:0 var(--s2);white-space:pre}
pre.diff .add{background:var(--add-bg);color:var(--steady)}
pre.diff .del{background:var(--del-bg);color:var(--flicker)}
pre.diff .hunk{color:var(--muted)}
pre.diff .meta{color:var(--muted)}
.diff-more{font-size:13px;color:var(--muted);margin:var(--s1) 0 0}
.diff-print{display:none}
.diff-missing{border:1px dashed var(--flicker);border-radius:4px;padding:var(--s1) var(--s2);font-size:14px}

/* ghosts */
.ghost-list{display:grid;gap:var(--s2)}
.ghost-card{border:1.5px dashed var(--ghost);border-radius:6px;padding:var(--s3)}
.ghost-card h3{font-size:16px;font-weight:400;margin:0}
.ghost-why{color:var(--muted);margin:var(--s1) 0 0;font-size:14px;max-width:72ch}

/* the night, honestly */
.honest{display:grid;grid-template-columns:minmax(180px,240px) minmax(0,1fr);gap:var(--s2) var(--s4);margin:0}
.honest dt{font-family:var(--serif);font-size:18px;line-height:1.4}
.honest dd{margin:0;line-height:1.6;min-width:0;overflow-wrap:anywhere}
.honest ul{margin:0;padding-left:18px}
.warn{color:var(--flicker)}
.ok{color:var(--steady)}

footer{margin-top:var(--s6);border-top:1px solid var(--line);padding:var(--s4) 0 var(--s6);font-size:13px;color:var(--muted)}
footer dl{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px var(--s3);margin:0 0 var(--s2)}
footer dt{color:var(--muted)}footer dd{margin:0;font-family:var(--mono);color:var(--ink);overflow-wrap:anywhere}
.print-only{display:none}

@media (max-width:640px){
 .wrap{padding:0 var(--s2)}
 .masthead{padding-top:var(--s5)}
 .log::before{left:63px}
 .entry{grid-template-columns:52px 24px minmax(0,1fr)}
 .entry .rt{font-size:11.5px}
 .case{padding:var(--s2)}
 .case dl,.ghost-card dl,.honest{grid-template-columns:minmax(0,1fr);gap:2px}
 .case dd,.ghost-card dd{margin-bottom:var(--s1)}
 .honest dd{margin-bottom:var(--s2)}
 .needs>li{grid-template-columns:32px 1fr}
 .needs>li::before{font-size:26px}
 .meter-row{grid-template-columns:44px minmax(60px,1fr) auto;gap:var(--s1)}
 .sec-head h2{font-size:25px}
}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
@media print{
 :root,[data-theme]{color-scheme:light;--bg:#fff;--panel:#fff;--line:#d9cfbd;--ink:#1d2433;--muted:#4c5568;--accent:#c2570c;--accent-ink:#9c4409;--steady:#1d6b45;--flicker:#b42318;--ghost:#4f5b78;--code-bg:#fff}
 *,*::before,*::after{animation:none!important;transition:none!important}
 body{font-size:10.5pt;line-height:1.45}
 .wrap{max-width:none;padding:0}
 .masthead{padding:0 0 12pt}
 .headline{font-size:24pt;margin:10pt 0}
 section{padding-top:16pt}
 .sec-head h2{font-size:17pt}
 .theme-toggle,.chips,.copy,.expander,.skip,.tip,.case-link,.legend{display:none!important}
 .entry[data-print=hide]{display:none}
 .case[data-print=open]{display:block!important}
 .case{break-inside:avoid;padding:8pt;margin:4pt 0 8pt}
 pre.diff,.diff-more{display:none}
 .diff-print{display:block;font-size:9.5pt}
 .needs>li{break-inside:avoid;padding:8pt 0}
 .bar,.span-quiet,.span-dead,.g{-webkit-print-color-adjust:exact;print-color-adjust:exact}
 .print-only{display:block;color:var(--muted);font-size:9.5pt}
 a{color:inherit;text-decoration:none}
 footer{margin-top:16pt;padding:8pt 0 0}
}
`;

/** Runs before first paint: the saved theme, else the system preference (light means Morning). */
export const THEME_BOOT_JS = String.raw`(function(){var t=null;try{t=localStorage.getItem("nightshift-theme")}catch(e){}if(t!=="night"&&t!=="morning"){t=window.matchMedia&&window.matchMedia("(prefers-color-scheme: light)").matches?"morning":"night"}document.documentElement.setAttribute("data-theme",t)})();`;

export const REPORT_JS = String.raw`
(function () {
  "use strict";
  var root = document.documentElement;
  var data = {};
  try { data = JSON.parse(document.getElementById("report-data").textContent || "{}"); } catch (e) { data = {}; }
  var live = document.getElementById("live");
  function announce(text) {
    if (!live) return;
    live.textContent = "";
    window.setTimeout(function () { live.textContent = text; }, 40);
  }
  function each(selector, fn) { Array.prototype.forEach.call(document.querySelectorAll(selector), fn); }

  /* Night | Morning */
  function setTheme(theme, save) {
    root.setAttribute("data-theme", theme);
    each("[data-theme-choice]", function (b) { b.setAttribute("aria-pressed", String(b.getAttribute("data-theme-choice") === theme)); });
    if (save) { try { localStorage.setItem("nightshift-theme", theme); } catch (e) { /* private mode */ } }
  }
  setTheme(root.getAttribute("data-theme") || "night", false);
  each("[data-theme-choice]", function (b) {
    b.addEventListener("click", function () { setTheme(b.getAttribute("data-theme-choice"), true); });
  });

  /* case files */
  function setOpen(button, open) {
    var panel = document.getElementById(button.getAttribute("aria-controls"));
    if (!panel) return;
    button.setAttribute("aria-expanded", String(open));
    panel.hidden = !open;
    var label = button.querySelector(".label");
    if (label) label.textContent = open ? "Close case file" : "Open case file";
  }
  each("button.expander", function (b) {
    b.addEventListener("click", function () { setOpen(b, b.getAttribute("aria-expanded") !== "true"); });
  });
  function openCase(id) {
    var button = document.querySelector('button.expander[aria-controls="' + id + '"]');
    if (!button) return;
    var entry = button.closest(".entry");
    if (entry && entry.hidden) applyFilter("all");
    setOpen(button, true);
    button.focus();
    if (button.scrollIntoView) button.scrollIntoView({ block: "center" });
  }
  each("[data-open-case]", function (el) {
    el.addEventListener("click", function (event) {
      event.preventDefault();
      openCase(el.getAttribute("data-open-case"));
    });
  });

  /* logbook filters */
  var entries = document.querySelectorAll(".log .entry");
  var emptyNote = document.getElementById("log-empty");
  function applyFilter(filter) {
    each("[data-filter]", function (c) { c.setAttribute("aria-pressed", String(c.getAttribute("data-filter") === filter)); });
    var shown = 0;
    Array.prototype.forEach.call(entries, function (entry) {
      var visible = filter === "all" || entry.getAttribute("data-group") === filter;
      entry.hidden = !visible;
      if (visible) shown += 1;
    });
    if (emptyNote) emptyNote.hidden = shown !== 0;
    announce(shown + (shown === 1 ? " entry" : " entries") + " shown");
  }
  each("[data-filter]", function (c) {
    c.addEventListener("click", function () { applyFilter(c.getAttribute("data-filter")); });
  });

  /* copy buttons */
  function fallbackCopy(text) {
    var area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    var ok = false;
    try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
    document.body.removeChild(area);
    return ok;
  }
  each("button.copy", function (b) {
    var label = b.querySelector(".label");
    var original = label ? label.textContent : "Copy";
    function done(ok) {
      if (label) label.textContent = ok ? "Copied" : "Copy failed";
      announce(ok ? "Copied to the clipboard" : "Copy failed: select the command and copy it by hand");
      window.setTimeout(function () { if (label) label.textContent = original; }, 1600);
    }
    b.addEventListener("click", function () {
      var text = b.getAttribute("data-copy") || "";
      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(fallbackCopy(text)); });
      } else {
        done(fallbackCopy(text));
      }
    });
  });

  /* the watch: tooltips */
  var tip = document.getElementById("watch-tip");
  var ticks = (data.timeline && data.timeline.ticks) || [];
  function hideTip() { if (tip) tip.hidden = true; }
  function showTip(button) {
    var tick = ticks[Number(button.getAttribute("data-tick"))];
    if (!tip || !tick) return;
    tip.textContent = "";
    var when = document.createElement("strong");
    when.textContent = button.getAttribute("data-when") || "";
    tip.appendChild(when);
    tip.appendChild(document.createTextNode(" \u00b7 " + tick.label));
    if (tick.testId) {
      tip.appendChild(document.createElement("br"));
      var name = document.createElement("code");
      name.textContent = tick.testId;
      tip.appendChild(name);
    }
    var left = Number.parseFloat(button.style.left) || 0;
    tip.style.left = button.style.left;
    tip.className = "tip" + (left < 18 ? " edge-l" : left > 82 ? " edge-r" : "");
    tip.hidden = false;
  }
  each(".tick", function (b) {
    b.addEventListener("mouseenter", function () { showTip(b); });
    b.addEventListener("focus", function () { showTip(b); });
    b.addEventListener("mouseleave", hideTip);
    b.addEventListener("blur", hideTip);
    b.addEventListener("keydown", function (event) { if (event.key === "Escape") hideTip(); });
  });
})();
`;
