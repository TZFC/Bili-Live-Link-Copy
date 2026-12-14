// ==UserScript==
// @name                 Bilibili Live URL Copy
// @name:zh-CN           Bilibili 直播流链接复制器
// @namespace            https://github.com/TZFC
// @version              2.1.0
// @description          Dropdown lists QNs from current_qn + accept_qn. Default selection = lowest fMP4 QN. On copy, query Bilibili gateway with that QN to get the correct URL/host. Prefers HLS fMP4.
// @description:zh-CN    下拉列出 current_qn + accept_qn。默认选中最低 fMP4 清晰度。点击复制时按所选清晰度请求网关返回正确 URL/主机。偏好 HLS fMP4。
// @author               tianzifangchen
// @match                *://live.bilibili.com/*
// @icon                 https://www.bilibili.com/favicon.ico
// @license              GPL-3.0
// @run-at               document-idle
// @grant                unsafeWindow
// @grant                GM_setClipboard
// @grant                GM_xmlhttpRequest
// @connect              api.live.bilibili.com
// @downloadURL          https://github.com/TZFC/Bili-Live-Link-Copy/raw/refs/heads/main/bili-live-link-copy.user.js
// @updateURL            https://github.com/TZFC/Bili-Live-Link-Copy/raw/refs/heads/main/bili-live-link-copy.user.js
// ==/UserScript==

(function () {
  'use strict';

  const DEFAULT_BTN_TEXT = '复制直播流 URL';
  const REQUEST_TIMEOUT_MS = 15000;
  const WRAP_ID = 'blmuc_wrap';
  const STYLE_ID = 'blmuc_style';
  const SELECT_ID = 'blmuc_quality_select';

  const FALLBACK_QN_LABELS = {
    30000: '杜比',
    25000: '原画真彩',
    20000: '4K',
    15000: '2K',
    10000: '原画',
    400:   '蓝光',
    250:   '超清',
    150:   '高清',
    80:    '流畅'
  };

  // Prefer HLS fmp4 → HLS ts → FLV (fallback order only)
  const FORMAT_PRIORITY = { fmp4: 1, ts: 2, flv: 3 };

  function get_ready_header() {
    const head = document.getElementById('head-info-vm');
    return head?.querySelector(':scope > .header-center') ? head : null;
  }

  function wait_for_header(timeout_ms = 60000) {
    const immediate = get_ready_header();
    if (immediate) return Promise.resolve(immediate);

    return new Promise((resolve) => {
      const done = (head) => {
        observer.disconnect();
        clearTimeout(timer);
        resolve(head);
      };
      const observer = new MutationObserver(() => {
        const head = get_ready_header();
        if (head) done(head);
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
      const timer = setTimeout(() => done(get_ready_header()), timeout_ms);
    });
  }

  function mount_in_header(head, wrap) {
    const anchor = head.querySelector(':scope > .header-center');
    head.insertBefore(wrap, anchor);
  }

  function keep_mounted(head, wrap) {
    let queued = false;
    new MutationObserver(() => {
      if (wrap.isConnected || queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (!wrap.isConnected && head.isConnected) mount_in_header(head, wrap);
      });
    }).observe(head, { childList: true });
  }

  function get_room_id() {
    const id = Number(
      unsafeWindow.BilibiliLive?.ROOMID ||
      unsafeWindow.__NEPTUNE_IS_MY_WAIFU__?.roomInfoRes?.data?.room_info?.room_id ||
      location.pathname.match(/^\/(?:blanc\/)?(\d+)/)?.[1]
    );
    return Number.isFinite(id) && id > 0 ? id : null;
  }

  function get_anchor_uid() {
    const uid = Number(
      unsafeWindow.BilibiliLive?.ANCHOR_UID ||
      unsafeWindow.__NEPTUNE_IS_MY_WAIFU__?.roomInfoRes?.data?.room_info?.uid
    );
    return Number.isFinite(uid) && uid > 0 ? uid : 0;
  }

  function build_play_info_url(room_id, qn = 10000) {
    const params = new URLSearchParams({
      room_id: String(room_id),
      protocol: '0,1',
      format: '0,1,2',
      codec: '0,1',
      qn: String(qn),
      platform: 'web',
      dolby: '5',
      panorama: '1'
    });
    return `https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo?${params}`;
  }

  function build_gateway_url(cid, mid, qn) {
    const params = new URLSearchParams({
      cid: String(cid),
      mid: String(mid || 0),
      qn: String(qn),
      pt: 'web',
      p2p_type: '-1',
      net: '0',
      free_type: '0',
      build: '0',
      feature: '2',
      drm_type: '0',
      cam_id: '0'
    });
    return `https://api.live.bilibili.com/xlive/play-gateway/master/url?${params}`;
  }

  function gm_request(url, extra = {}) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        timeout: REQUEST_TIMEOUT_MS,
        ...extra,
        onload: resolve,
        onerror: () => reject(new Error('Network error')),
        ontimeout: () => reject(new Error('Request timeout')),
        onabort: () => reject(new Error('Request aborted'))
      });
    });
  }

  async function gm_get_json(url) {
    const res = await gm_request(url, { headers: { Accept: 'application/json' } });
    if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
    return JSON.parse(res.responseText);
  }

  async function gm_fetch_raw(url) {
    const res = await gm_request(url, { responseType: 'text' });
    const ct = (res.responseHeaders || '').match(/^content-type:\s*(.+)$/im)?.[1] || '';
    return {
      text: res.responseText || '',
      contentType: ct.trim().toLowerCase(),
      finalUrl: res.finalUrl || url,
      status: res.status
    };
  }

  function depth_find_url(obj, keys) {
    const stack = [obj];
    while (stack.length) {
      const cur = stack.pop();
      if (!cur || typeof cur !== 'object') continue;
      for (const [k, v] of Object.entries(cur)) {
        if (keys.includes(k) && typeof v === 'string' && /^https?:\/\//.test(v)) return v;
        if (v && typeof v === 'object') stack.push(v);
      }
    }
    return null;
  }

  function build_qn_label_map(play_info) {
    const map = { ...FALLBACK_QN_LABELS };
    for (const item of play_info?.data?.playurl_info?.playurl?.g_qn_desc || []) {
      const qn = Number(item?.qn);
      const desc = item?.desc?.trim();
      if (Number.isFinite(qn) && desc) map[qn] = desc;
    }
    return map;
  }

  function choose_direct_url_for_current_qn(play_info, target_qn) {
    const streams = play_info?.data?.playurl_info?.playurl?.stream || [];
    let best = null;
    let best_score = Infinity;

    for (const s of streams) {
      for (const f of s.format || []) {
        const score = FORMAT_PRIORITY[String(f.format_name || '').toLowerCase()] ?? 99;
        if (score >= best_score) continue;
        for (const c of f.codec || []) {
          if (Number(c.current_qn) !== Number(target_qn)) continue;
          const info = c.url_info?.[0];
          if (info?.host && c.base_url && info?.extra) {
            best_score = score;
            best = info.host + c.base_url + info.extra;
          }
        }
      }
    }
    return best;
  }

  function collect_qns_with_fmp4_bias(play_info) {
    const streams = play_info?.data?.playurl_info?.playurl?.stream || [];
    const all_qns = new Set();
    const fmp4_qns = new Set();

    for (const s of streams) {
      for (const f of s.format || []) {
        const is_fmp4 = String(f.format_name || '').toLowerCase() === 'fmp4';
        for (const c of f.codec || []) {
          for (const raw of [c.current_qn, ...(c.accept_qn || [])]) {
            const qn = Number(raw);
            if (Number.isFinite(qn) && qn > 0) {
              all_qns.add(qn);
              if (is_fmp4) fmp4_qns.add(qn);
            }
          }
        }
      }
    }

    return {
      all_qns_sorted: Array.from(all_qns).sort((a, b) => a - b),
      fmp4_qns_sorted: Array.from(fmp4_qns).sort((a, b) => a - b)
    };
  }

  function inject_styles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      .blmuc_wrap {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        flex: 0 0 auto;
        margin-left: 12px;
        white-space: nowrap;
        z-index: 2;
      }
      .blmuc_btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        height: 28px;
        padding: 0 10px;
        border: none;
        border-radius: 6px;
        font-size: 12px;
        line-height: 1;
        font-weight: 600;
        cursor: pointer;
        box-sizing: border-box;
        background-image: linear-gradient(135deg, #ff7ac6 0%, #8aa8ff 100%);
        color: #111;
        box-shadow: 0 2px 6px rgba(0, 0, 0, .2);
        transition: transform .08s ease, filter .15s ease, opacity .15s ease;
      }
      .blmuc_btn:hover:not(:disabled) { filter: brightness(1.06); }
      .blmuc_btn:active:not(:disabled) { transform: translateY(1px); }
      .blmuc_btn:focus-visible,
      .blmuc_sel:focus-visible { outline: 2px solid #8aa8ff; outline-offset: 1px; }
      .blmuc_btn:disabled { opacity: .68; cursor: wait; }
      .blmuc_sel {
        height: 28px;
        border-radius: 6px;
        padding: 0 6px;
        font-size: 12px;
        line-height: 1;
        box-sizing: border-box;
        cursor: pointer;
        border: 1px solid var(--line_bold, #46494d);
        background: var(--bg1_float, #242628);
        color: var(--text1, #e7e9eb);
        box-shadow: 0 1px 4px rgba(0, 0, 0, .12);
      }
      .blmuc_sel:disabled { opacity: .6; cursor: not-allowed; }
      .blmuc_sel option {
        background: var(--bg1_float, #242628);
        color: var(--text1, #e7e9eb);
      }
    `;
    document.head.appendChild(style);
  }

  function create_controls() {
    document.getElementById(WRAP_ID)?.remove();

    const wrap = document.createElement('div');
    wrap.id = WRAP_ID;
    wrap.className = 'blmuc_wrap';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'blmuc_btn';
    btn.textContent = '加载中...';
    btn.disabled = true;

    const sel = document.createElement('select');
    sel.className = 'blmuc_sel';
    sel.id = SELECT_ID;
    sel.disabled = true;
    sel.title = '选择清晰度';

    wrap.append(btn, sel);
    return { wrap, btn, sel };
  }

  function fill_quality_select(select_node, qns, label_map, default_qn) {
    select_node.textContent = '';
    for (const qn of qns) {
      const opt = document.createElement('option');
      opt.value = String(qn);
      opt.textContent = label_map[qn] ? `${label_map[qn]} (${qn})` : `品质 ${qn}`;
      select_node.appendChild(opt);
    }
    select_node.value = String(default_qn);
  }

  async function resolve_gateway_url(cid, mid, qn) {
    const res = await gm_fetch_raw(build_gateway_url(cid, mid, qn));
    if (res.status < 200 || res.status >= 300) return null;

    const trimmed = res.text.trim();
    if (trimmed.startsWith('{')) {
      try {
        const found = depth_find_url(JSON.parse(trimmed), ['master_url', 'm3u8_master_url']);
        if (found) return found;
      } catch {}
    }

    const looks_m3u8 = trimmed.startsWith('#EXTM3U') || /mpegurl|m3u8/.test(res.contentType);
    return looks_m3u8 ? res.finalUrl : null;
  }

  async function main() {
    if (!/^\/(?:blanc\/)?\d+/.test(location.pathname)) return;

    inject_styles();

    const head = await wait_for_header();
    if (!head) return;

    const { wrap, btn, sel } = create_controls();
    mount_in_header(head, wrap);
    keep_mounted(head, wrap);

    const state = {
      room_id: get_room_id(),
      play_info: null,
      cid: null,
      mid: get_anchor_uid(),
      default_qn: null,
      ready: false,
      in_flight: false,
      status_timer: null
    };

    const flash_status = (text, ms = 1200) => {
      clearTimeout(state.status_timer);
      btn.textContent = text;
      state.status_timer = setTimeout(() => {
        state.status_timer = null;
        btn.textContent = DEFAULT_BTN_TEXT;
      }, ms);
    };

    async function load_room_info() {
      state.room_id ||= get_room_id();
      if (!state.room_id) {
        btn.textContent = '未获取房间号';
        btn.disabled = true;
        return;
      }

      btn.disabled = true;
      sel.disabled = true;
      btn.textContent = '加载中...';

      let play_info;
      try {
        play_info = await gm_get_json(build_play_info_url(state.room_id));
      } catch (e) {
        console.warn('[blmuc] 获取房间流信息失败', e);
        btn.textContent = '重试加载';
        btn.disabled = false;
        return;
      }

      if (play_info?.code !== 0) {
        console.warn('[blmuc] getRoomPlayInfo 错误', play_info?.code, play_info?.message);
        btn.textContent = '重试加载';
        btn.disabled = false;
        return;
      }

      state.play_info = play_info;
      state.cid = Number(play_info.data?.playurl_info?.playurl?.cid || play_info.data?.room_id) || null;
      state.mid ||= Number(play_info.data?.uid) || get_anchor_uid();

      const { all_qns_sorted, fmp4_qns_sorted } = collect_qns_with_fmp4_bias(play_info);
      if (!all_qns_sorted.length) {
        btn.textContent = play_info.data?.live_status === 1 ? '无可用清晰度' : '未开播(点击重试)';
        btn.disabled = false;
        state.ready = false;
        return;
      }

      state.default_qn = fmp4_qns_sorted[0] ?? all_qns_sorted[0];
      fill_quality_select(sel, all_qns_sorted, build_qn_label_map(play_info), state.default_qn);

      state.ready = true;
      sel.disabled = false;
      btn.disabled = false;
      btn.textContent = DEFAULT_BTN_TEXT;
    }

    btn.addEventListener('click', async () => {
      if (state.in_flight) return;
      state.in_flight = true;

      if (!state.ready) {
        try { await load_room_info(); }
        finally { state.in_flight = false; }
        return;
      }

      btn.disabled = true;
      clearTimeout(state.status_timer);
      btn.textContent = '获取中...';

      try {
        const qn = Number(sel.value || state.default_qn);

        if (state.cid) {
          const final_url = await resolve_gateway_url(state.cid, state.mid, qn);
          if (final_url) {
            GM_setClipboard(final_url, { type: 'text', mimetype: 'text/plain' });
            flash_status('已复制', 1000);
            return;
          }
        }

        let direct = choose_direct_url_for_current_qn(state.play_info, qn);
        if (!direct && state.room_id) {
          try {
            const fresh = await gm_get_json(build_play_info_url(state.room_id, qn));
            direct = choose_direct_url_for_current_qn(fresh, qn);
          } catch {}
        }
        if (direct) {
          GM_setClipboard(direct, { type: 'text', mimetype: 'text/plain' });
          flash_status('已复制(直链)', 1000);
          return;
        }

        flash_status('未找到链接', 1200);
      } catch (e) {
        console.error('[blmuc] 复制失败', e);
        flash_status('出错', 1200);
      } finally {
        state.in_flight = false;
        btn.disabled = false;
      }
    });

    await load_room_info();
  }

  main();
})();
