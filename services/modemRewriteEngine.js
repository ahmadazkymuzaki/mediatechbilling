/**
 * Modem Web Reverse Proxy — HTML/CSS/JS Rewrite & Firmware Compatibility Engine
 * MediaTech Billing
 *
 * Ensures all HTML links, forms, framesets, meta-refreshes, CSS url()/@import,
 * fetch/XHR/WebSocket calls, and multi-frame `top` references stay strictly
 * inside `/admin/modem-proxy/session/<sessionId>/...` without ever leaking
 * requests directly to private LAN IPs from the admin's browser.
 */

function buildProxyPrefixes(sessionId) {
    return {
        httpPrefix: `/admin/modem-proxy/session/${sessionId}`,
        wsPrefix: `/admin/modem-proxy/ws/${sessionId}`
    };
}

function isIgnorableUrl(raw) {
    if (!raw || typeof raw !== 'string') return true;
    const t = raw.trim();
    if (!t) return true;
    const lower = t.toLowerCase();
    return (
        lower.startsWith('javascript:') ||
        lower.startsWith('data:') ||
        lower.startsWith('blob:') ||
        lower.startsWith('mailto:') ||
        lower.startsWith('tel:') ||
        lower.startsWith('about:') ||
        lower.startsWith('#')
    );
}

/**
 * Rewrites a URL appearing inside a modem document at `currentModemPath` so that
 * it points to `/admin/modem-proxy/session/<sessionId>/...`.
 */
function rewriteModemUrl(rawUrl, session, currentModemPath = '/') {
    if (rawUrl === null || rawUrl === undefined) return rawUrl;
    const str = String(rawUrl).trim();
    if (!str || isIgnorableUrl(str)) return rawUrl;

    const { httpPrefix } = buildProxyPrefixes(session.sessionId);
    if (str.startsWith(httpPrefix + '/') || str === httpPrefix || str.startsWith('/admin/modem-proxy/')) {
        return str;
    }

    const modemOrigin = `${session.scheme}://${session.ip}:${session.port}`;
    const defaultOriginNoPort = `${session.scheme}://${session.ip}`;
    const safeCurrent = currentModemPath && currentModemPath.startsWith('/') ? currentModemPath : '/' + (currentModemPath || '');

    // Root-relative path (e.g. "/cgi-bin/luci", "/login.asp", "/html/bbsp/wan.asp")
    if (str.startsWith('/') && !str.startsWith('//')) {
        return `${httpPrefix}${str}`;
    }

    try {
        const resolved = new URL(str, `${modemOrigin}${safeCurrent}`);
        if (resolved.hostname === session.ip) {
            return `${httpPrefix}${resolved.pathname}${resolved.search}${resolved.hash}`;
        }
        // Leave genuinely external URLs (e.g. vendor help links) untouched in markup
        if (str.startsWith('http://') || str.startsWith('https://') || str.startsWith('//')) {
            return rawUrl;
        }
    } catch (_) {
        // Fallback for quirky unencoded modem query strings (e.g. ZTE getpage.gch?pid=1002&nextpage=...)
        if (!str.includes('://')) {
            const baseDir = safeCurrent.endsWith('/')
                ? safeCurrent
                : safeCurrent.slice(0, safeCurrent.lastIndexOf('/') + 1) || '/';
            const joined = str.startsWith('/') ? str : (baseDir + str);
            return `${httpPrefix}${joined.startsWith('/') ? joined : '/' + joined}`;
        }
    }

    if (str.startsWith(defaultOriginNoPort)) {
        const rest = str.slice(defaultOriginNoPort.length) || '/';
        return `${httpPrefix}${rest.startsWith('/') ? rest : '/' + rest}`;
    }

    return rawUrl;
}

/**
 * Builds the early client-side runtime shim injected at the very top of <head>.
 * Handles:
 * - Virtualized `window.ModemTop` so <frameset>/<frame>/<iframe> modems (ZTE, Huawei,
 *   FiberHome, TP-Link) communicate across frames without breaking out of Billing iframe.
 * - Dynamic `fetch`, `XMLHttpRequest`, `WebSocket`, `window.open`, `setAttribute`,
 *   link clicks, and form submissions.
 * - Live status/path postMessage notifications to the Modem Viewer shell.
 */
function buildClientRuntimeScript(session, currentModemPath = '/') {
    const { httpPrefix, wsPrefix } = buildProxyPrefixes(session.sessionId);
    const safeCfg = JSON.stringify({
        sessionId: session.sessionId,
        ip: session.ip,
        port: Number(session.port),
        scheme: session.scheme,
        httpPrefix,
        wsPrefix,
        currentPath: currentModemPath || '/'
    }).replace(/</g, '\\u003c');

    return `<script data-mtb-modem-shim="1">(function(){
if(window.__MTB_MODEM_SHIM__)return;
window.__MTB_MODEM_SHIM__=true;
var CFG=${safeCfg};

window.ModemTop=(function(){
  var w=window;
  while(w.parent&&w.parent!==w){
    try{
      var p=w.parent.location.pathname||'';
      if(p.indexOf(CFG.httpPrefix)!==0)break;
      w=w.parent;
    }catch(e){break;}
  }
  return w;
})();

function rewriteUrl(u){
  if(!u||typeof u!=='string')return u;
  var t=u.trim();
  if(!t)return u;
  var low=t.toLowerCase();
  if(low.indexOf('javascript:')===0||low.indexOf('data:')===0||low.indexOf('blob:')===0||low.indexOf('mailto:')===0||low.indexOf('tel:')===0||low.indexOf('about:')===0||t.charAt(0)==='#')return u;
  if(t.indexOf(CFG.httpPrefix)===0||t.indexOf('/admin/modem-proxy/')===0)return t;
  if(t.charAt(0)==='/'&&t.charAt(1)!=='/'){
    return CFG.httpPrefix+t;
  }
  try{
    var abs=new URL(t,window.location.href);
    if(abs.hostname===CFG.ip){
      return CFG.httpPrefix+abs.pathname+abs.search+abs.hash;
    }
    if(abs.host===window.location.host){
      if(abs.pathname.indexOf(CFG.httpPrefix)===0||abs.pathname.indexOf('/admin/modem-proxy/')===0){
        return abs.pathname+abs.search+abs.hash;
      }
      return CFG.httpPrefix+abs.pathname+abs.search+abs.hash;
    }
  }catch(e){}
  return u;
}

function rewriteWsUrl(u){
  if(!u||typeof u!=='string')return u;
  var wsProto=window.location.protocol==='https:'?'wss://':'ws://';
  var t=u.trim();
  if(t.indexOf('/admin/modem-proxy/ws/')!==-1)return t;
  if(t.charAt(0)==='/'&&t.charAt(1)!=='/'){
    return wsProto+window.location.host+CFG.wsPrefix+t;
  }
  try{
    var abs=new URL(t,(window.location.protocol==='https:'?'wss://':'ws://')+window.location.host);
    if(abs.hostname===CFG.ip||abs.host===window.location.host){
      var p=abs.pathname||'';
      if(p.indexOf(CFG.httpPrefix)===0)p=p.slice(CFG.httpPrefix.length)||'/';
      if(p.indexOf(CFG.wsPrefix)===0)return wsProto+window.location.host+p+abs.search;
      return wsProto+window.location.host+CFG.wsPrefix+(p.charAt(0)==='/'?p:'/'+p)+abs.search;
    }
  }catch(e){}
  return u;
}

window.__mtbRewriteUrl=rewriteUrl;

// Intercept XMLHttpRequest
var OrigXHR=window.XMLHttpRequest;
if(OrigXHR){
  var PatchedXHR=function(){
    var xhr=new OrigXHR();
    var origOpen=xhr.open;
    xhr.open=function(method,url){
      var args=Array.prototype.slice.call(arguments);
      if(typeof url==='string')args[1]=rewriteUrl(url);
      return origOpen.apply(xhr,args);
    };
    return xhr;
  };
  PatchedXHR.prototype=OrigXHR.prototype;
  try{Object.keys(OrigXHR).forEach(function(k){PatchedXHR[k]=OrigXHR[k];});}catch(e){}
  PatchedXHR.UNSENT=0;PatchedXHR.OPENED=1;PatchedXHR.HEADERS_RECEIVED=2;PatchedXHR.LOADING=3;PatchedXHR.DONE=4;
  window.XMLHttpRequest=PatchedXHR;
}

// Intercept fetch()
if(window.fetch){
  var origFetch=window.fetch.bind(window);
  window.fetch=function(input,init){
    try{
      if(typeof input==='string'){
        input=rewriteUrl(input);
      }else if(input&&typeof input==='object'&&input.url){
        var nu=rewriteUrl(input.url);
        if(nu!==input.url)input=new Request(nu,input);
      }
    }catch(e){}
    return origFetch(input,init);
  };
}

// Intercept WebSocket
if(window.WebSocket){
  var OrigWS=window.WebSocket;
  var PatchedWS=function(url,protocols){
    var target=rewriteWsUrl(String(url||''));
    return protocols!==undefined?new OrigWS(target,protocols):new OrigWS(target);
  };
  PatchedWS.prototype=OrigWS.prototype;
  PatchedWS.CONNECTING=OrigWS.CONNECTING;PatchedWS.OPEN=OrigWS.OPEN;PatchedWS.CLOSING=OrigWS.CLOSING;PatchedWS.CLOSED=OrigWS.CLOSED;
  window.WebSocket=PatchedWS;
}

// Intercept window.open
if(window.open){
  var origWinOpen=window.open.bind(window);
  window.open=function(url,name,specs){
    return origWinOpen(url?rewriteUrl(String(url)):url,name,specs);
  };
}

// Intercept setAttribute for dynamically created DOM elements
if(window.Element&&Element.prototype&&Element.prototype.setAttribute){
  var origSetAttr=Element.prototype.setAttribute;
  Element.prototype.setAttribute=function(name,val){
    if(typeof name==='string'&&typeof val==='string'){
      var low=name.toLowerCase();
      if(low==='src'||low==='href'||low==='action'){
        val=rewriteUrl(val);
      }
    }
    return origSetAttr.call(this,name,val);
  };
}

// Intercept programmatic form.submit()
if(window.HTMLFormElement&&HTMLFormElement.prototype){
  var origSubmit=HTMLFormElement.prototype.submit;
  HTMLFormElement.prototype.submit=function(){
    try{
      var act=this.getAttribute('action');
      this.setAttribute('action',rewriteUrl(act||window.location.pathname+window.location.search));
    }catch(e){}
    return origSubmit.call(this);
  };
}

document.addEventListener('click',function(e){
  var a=e.target&&e.target.closest?e.target.closest('a[href]'):null;
  if(!a)return;
  var raw=a.getAttribute('href');
  if(!raw||isNaN(0)){}
  var rw=rewriteUrl(raw);
  if(rw&&rw!==raw){
    a.setAttribute('href',rw);
  }
},true);

document.addEventListener('submit',function(e){
  var f=e.target;
  if(!f||f.tagName!=='FORM')return;
  var raw=f.getAttribute('action');
  f.setAttribute('action',rewriteUrl(raw||(window.location.pathname+window.location.search)));
},true);

function notifyViewer(){
  if(window!==window.ModemTop)return;
  try{
    var relPath=window.location.pathname||'';
    if(relPath.indexOf(CFG.httpPrefix)===0)relPath=relPath.slice(CFG.httpPrefix.length)||'/';
    window.parent.postMessage({
      type:'modem-loaded',
      sessionId:CFG.sessionId,
      ip:CFG.ip,
      port:CFG.port,
      scheme:CFG.scheme,
      path:relPath+(window.location.search||''),
      title:document.title||''
    },window.location.origin);
  }catch(e){}
}

notifyViewer();
window.addEventListener('DOMContentLoaded',notifyViewer);
window.addEventListener('load',notifyViewer);
})();</script>`;
}

function rewriteFrameBustingJs(code, session) {
    if (!code || typeof code !== 'string') return code;
    const { httpPrefix } = buildProxyPrefixes(session.sessionId);
    let out = code;

    // Rewrite hardcoded http(s)://<modem-ip>(:<port>)?/... literals inside scripts
    const escapedIp = session.ip.replace(/\./g, '\\.');
    const ipUrlRegex = new RegExp(`https?:\\/\\/${escapedIp}(?::${session.port})?(\\/[^"'\\s<>)]*)?`, 'gi');
    out = out.replace(ipUrlRegex, (_, pathPart) => `${httpPrefix}${pathPart || '/'}`);

    // Virtualize `top` references so multi-frame ONT firmwares stay inside #modemFrame
    out = out.replace(/\bwindow\.top\b/g, 'window.ModemTop');
    out = out.replace(/\btop\s*\.\s*(location|frames|document|mainFrame|menuFrame|topFrame|leftFrame|bottomFrame|headerFrame|contentFrame)/g, 'window.ModemTop.$1');
    out = out.replace(/\btop\s*\[/g, 'window.ModemTop[');
    out = out.replace(/\btop\s*([!=]==?)\s*(self|window|parent)\b/g, 'window.ModemTop $1 $2');
    out = out.replace(/\b(self|window|parent)\s*([!=]==?)\s*top\b/g, '$1 $2 window.ModemTop');

    return out;
}

function rewriteModemCss(css, session, currentModemPath = '/') {
    if (!css || typeof css !== 'string') return css;
    let out = css;

    // Rewrite @import "path.css" or @import 'path.css' (when not using url())
    out = out.replace(/@import\s+(['"])([^'"]+)\1/gi, (match, quote, url) => {
        return `@import ${quote}${rewriteModemUrl(url, session, currentModemPath)}${quote}`;
    });

    // Rewrite url(...)
    out = out.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (match, quote, url) => {
        const trimmed = String(url || '').trim();
        if (isIgnorableUrl(trimmed)) return match;
        const q = quote || "'";
        return `url(${q}${rewriteModemUrl(trimmed, session, currentModemPath)}${q})`;
    });

    return out;
}

function rewriteHtmlTagAttributes(tagHtml, session, safeCurrent, httpPrefix) {
    let tag = tagHtml;

    // 1. Rewrite quoted attributes inside this HTML tag: href, src, action, poster, data-src, background
    tag = tag.replace(/\b(href|src|action|poster|data-src|background)\s*=\s*(["'])([^"']*)\2/gi, (m, attr, q, val) => {
        if (attr.toLowerCase() === 'action' && !val.trim()) {
            return `${attr}=${q}${httpPrefix}${safeCurrent}${q}`;
        }
        return `${attr}=${q}${rewriteModemUrl(val, session, safeCurrent)}${q}`;
    });

    // 2. Rewrite unquoted src/href/action on legacy tags (<frame src=menu.htm>)
    tag = tag.replace(/(\s)(src|href|action)=([^\s"'>]+)/gi, (m, space, attr, val) => {
        return `${space}${attr}="${rewriteModemUrl(val, session, safeCurrent)}"`;
    });

    // 3. Rewrite inline style="...url(...)..." inside this HTML tag only
    tag = tag.replace(/\bstyle\s*=\s*(["'])([\s\S]*?)\1/gi, (m, q, styleVal) => {
        const rewrittenStyle = rewriteModemCss(styleVal, session, safeCurrent);
        return `style=${q}${rewrittenStyle}${q}`;
    });

    return tag;
}

function rewriteModemHtml(html, session, currentModemPath = '/') {
    if (!html || typeof html !== 'string') return html;
    const { httpPrefix } = buildProxyPrefixes(session.sessionId);
    const safeCurrent = currentModemPath && currentModemPath.startsWith('/') ? currentModemPath : '/' + (currentModemPath || '');

    const stashedBlocks = [];
    const stash = (content) => {
        const token = `\x00MTB_BLOCK_${stashedBlocks.length}\x00`;
        stashedBlocks.push(content);
        return token;
    };

    let out = html;

    // 1. Isolate <script>...</script> FIRST so HTML/CSS regexes NEVER corrupt JavaScript code/strings!
    out = out.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (m, rawAttrs, jsBody) => {
        if (rawAttrs.includes('data-mtb-modem-shim')) return stash(m);
        const rewrittenOpenTag = rewriteHtmlTagAttributes(`<script${rawAttrs}>`, session, safeCurrent, httpPrefix);
        const rewrittenJs = jsBody ? rewriteFrameBustingJs(jsBody, session) : jsBody;
        return stash(`${rewrittenOpenTag}${rewrittenJs}</script>`);
    });

    // 2. Isolate <style>...</style> and apply CSS-only rewriting
    out = out.replace(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi, (m, rawAttrs, cssBody) => {
        const rewrittenCss = cssBody ? rewriteModemCss(cssBody, session, safeCurrent) : cssBody;
        return stash(`<style${rawAttrs}>${rewrittenCss}</style>`);
    });

    // 3. Rewrite <base href="...">
    out = out.replace(/<base\b([^>]*?)\bhref\s*=\s*(["'])([^"']*)\2([^>]*)>/gi, (m, pre, q, url, post) => {
        return `<base${pre}href=${q}${rewriteModemUrl(url || '/', session, safeCurrent)}${q}${post}>`;
    });

    // 4. Rewrite <meta http-equiv="refresh" content="0; url=...">
    out = out.replace(/(<meta\b[^>]*?http-equiv\s*=\s*["']?refresh["']?[^>]*?content\s*=\s*["']\s*\d+\s*;\s*url\s*=\s*)([^"'>\s]+)(["'][^>]*>)/gi,
        (m, prefix, targetUrl, suffix) => {
            const cleanTarget = targetUrl.replace(/^['"]|['"]$/g, '');
            return `${prefix}${rewriteModemUrl(cleanTarget, session, safeCurrent)}${suffix}`;
        }
    );

    // 5. Rewrite attributes ONLY inside actual HTML opening tags (<tag ...>), never in text nodes
    out = out.replace(/<([a-zA-Z][a-zA-Z0-9:-]*)(\s[^<>]*?)?>/g, (tagMatch, tagName) => {
        const lower = tagName.toLowerCase();
        if (lower === 'meta' || lower === 'base') return tagMatch;
        let rewritten = rewriteHtmlTagAttributes(tagMatch, session, safeCurrent, httpPrefix);
        if (lower === 'form' && !/\baction\s*=/i.test(rewritten)) {
            rewritten = rewritten.replace(/^<form\b/i, `<form action="${httpPrefix}${safeCurrent}"`);
        }
        return rewritten;
    });

    // 6. Restore stashed <style> and <script> blocks
    out = out.replace(/\x00MTB_BLOCK_(\d+)\x00/g, (_, idx) => stashedBlocks[Number(idx)]);

    // 7. Inject early runtime shim at the top of <head> (or top of <frameset>/<html>)
    const shim = buildClientRuntimeScript(session, safeCurrent);
    if (/<head\b[^>]*>/i.test(out)) {
        out = out.replace(/<head\b[^>]*>/i, (m) => `${m}${shim}`);
    } else if (/<html\b[^>]*>/i.test(out)) {
        out = out.replace(/<html\b[^>]*>/i, (m) => `${m}<head>${shim}</head>`);
    } else {
        out = shim + out;
    }

    return out;
}

module.exports = {
    buildProxyPrefixes,
    rewriteModemUrl,
    rewriteModemHtml,
    rewriteModemCss,
    rewriteFrameBustingJs,
    buildClientRuntimeScript
};
