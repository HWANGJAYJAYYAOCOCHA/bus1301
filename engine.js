/* 1301 알리미 — 예측 엔진 (브라우저·Node 공용)
   1301번은 송도공영차고지(1번)가 기점이고 인천대학교공과대학(2번)이 두 번째 정류장이다.
   (1) 서울에서 돌아오는 버스의 위치 → 차고지 도착 + 회차 시간
   (2) 공과대학 정류장을 실제로 지나간 시각을 쌓아 요일별 '숨은 시간표'를 학습
   두 추정을 역분산 가중으로 합친다. */
(function (root) {
  'use strict';

  const STOPS = ["송도공영차고지","인천대학교공과대학","인천대학교자연과학대학","미추홀공원","송도더샵퍼스트월드(서문)","해양경찰청","송도풍림아이원2단지","금호아파트","한진아파트","연세대송도캠퍼스입구","운전면허시험장","남동소래아트홀","에코메트로7단지","원동초등학교","논현동힐스테이트","청능로사거리","논현8단지동산마을","논현중학교","큰방죽삼거리","남동중학교","삼익.광명아파트","한국건설생활환경시험연구원","장수초등학교","근로복지공단인천병원","사랑마을벽산.선경.삼익아파트","부천시청역3번출구","부천시청역1번출구","계룡리슈빌","신중동역6번출구","약대오거리","부천IC진입(미정차)","신월IC(미정차)","영등포세무서.선유고등학교","합정역(가상)","합정역","서교동","홍대입구역(가상)","홍대입구역","동교동삼거리","동교동삼거리","홍대입구역(가상)","홍대입구역","서교동","합정역(가상)","합정역(중)","영등포세무서.선유고등학교","신월IC(미정차)","부천IC출입(미정차)","약대오거리.내동중학교","신중동역5번출구","신중동역4번출구","부천시청역5번출구","부천시청역4번출구","하얀마을","복사골문화센터.한아름마을","근로복지공단인천병원","장수초등학교","한국건설생활환경시험연구원","삼익.광명아파트","남동중학교","큰방죽삼거리","논현중학교","논현8단지동산마을","청능로사거리","논현고잔동행정복지센터","원동초등학교","에코메트로7단지","남동소래아트홀","면허시험장","성지아파트","송도풍림아이원4단지","송도풍림아이원1단지","송도힐스테이트5단지","컨벤시아","송도지웰푸르지오시티","인천대학교자연과학대학","인천대학교공과대학","송도공영차고지"];

  // 2026-12-16 밤 인천 BIS 실측으로 정한 기본값 (학습이 쌓이면 대체됨)
  //  - 귀로 인천 구간 정거장당 평균 약 110초
  //  - 돌아온 차가 차고지에 들어간 뒤 그대로 운행을 마치기도 함 → 회차 추정은 불확실하게 둔다
  const DEFAULTS = { perStop: 100, turnaround: 12 * 60, turnaroundSd: 420 };
  // 운행 시간 (공과대학 정류장 기준, 분). 막차 22:30 — 이 밖의 예측·알림은 내지 않는다
  const SERVICE = { first: 5 * 60, last: 22 * 60 + 30 };

  const KST = 9 * 3600;
  const kstDate = t => new Date((t + KST) * 1000);           // UTC 메서드로 읽으면 한국 시각
  const midnight = t => Math.floor((t + KST) / 86400) * 86400 - KST;
  const daytype = t => { const d = kstDate(t).getUTCDay(); return d === 0 ? '일요일' : d === 6 ? '토요일' : '평일'; };
  const dateKey = t => kstDate(t).toISOString().slice(0, 10);
  const hhmm = t => { const d = kstDate(t); return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0'); };
  const median = a => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

  class Engine {
    constructor(data) {
      this.d = Object.assign({ deps: [], turn: [], per: [], stops: null }, data || {});
      this.live = {};      // id -> {seq, dir, plate, stop, first, last, since}
      this.atGarage = {};  // id -> 차고지 도착 추정 시각
      this.sent = [];      // [kind, targetT, ts]
      this.goT = {};
      this.interval = 20;
    }
    get stops() { return this.d.stops && this.d.stops.length >= 20 ? this.d.stops : STOPS; }
    get n() { return this.stops.length; }
    get ours() { const i = this.stops.slice(0, Math.max(3, this.n >> 1)).findIndex(s => s.includes('공과대학')); return i >= 0 ? i + 1 : 2; }
    isReturn(b) { return b.dir === 1 || (b.dir == null && b.seq > this.n / 2); }

    perStop() {
      const a = this.d.per.slice(-200);
      if (a.length < 8) return DEFAULTS.perStop;
      return a.reduce((s, x) => s + x[0], 0) / Math.max(1, a.reduce((s, x) => s + x[1], 0));
    }
    turnaround() { const a = this.d.turn.slice(-40); return a.length >= 3 ? median(a) : DEFAULTS.turnaround; }
    turnaroundSd() {
      const a = this.d.turn.slice(-40);
      if (a.length < 5) return DEFAULTS.turnaroundSd;
      const m = median(a);
      return Math.max(45, 1.4826 * median(a.map(x => Math.abs(x - m))));
    }

    slots(now, dtype) {
      dtype = dtype || daytype(now);
      const cutoff = now - 35 * 86400;
      const evs = this.d.deps.filter(e => e.t >= cutoff && daytype(e.t) === dtype)
        .map(e => [(e.t - midnight(e.t)) / 60, dateKey(e.t)]).sort((a, b) => a[0] - b[0]);
      const days = new Set(evs.map(x => x[1]));
      if (!evs.length) return { slots: [], days: 0 };
      const groups = []; let cur = [];
      for (const ev of evs) { if (cur.length && ev[0] - cur[cur.length - 1][0] > 4) { groups.push(cur); cur = []; } cur.push(ev); }
      groups.push(cur);
      const slots = [];
      for (const g of groups) {
        const ms = g.map(x => x[0]), ds = new Set(g.map(x => x[1]));
        if (ds.size >= 2 || days.size === 1)
          slots.push({ min: median(ms), spread: Math.max(1, (Math.max(...ms) - Math.min(...ms)) / 2), days: ds.size, rel: ds.size / days.size });
      }
      return { slots, days: days.size };
    }

    recentDep(id, now) { return this.d.deps.slice(-50).some(e => e.bus === id && now - e.t < 40 * 60); }

    // buses: [{id, plate, seq, stop, dir}]  — 새 기록이 생기면 true
    update(buses, now) {
      const n = this.n, ours = this.ours, seen = new Set();
      let changed = false;
      for (const b of buses) {
        if (!b.id) continue;
        seen.add(b.id);
        const p = this.live[b.id], seq = b.seq;
        // 공과대학 정류장 통과 감지 (가는 방향으로 ours~ours+4 에 처음 들어올 때)
        if (seq >= ours && seq <= ours + 4 && !this.isReturn(b)) {
          const fresh = !p || p.seq < ours || this.isReturn(p);
          if (fresh && !this.recentDep(b.id, now)) {
            const since = p ? p.last : now - this.interval;
            const gap = Math.min(this.interval, now - since);
            const t = now - (seq - ours) * 60 - gap / 2;
            this.d.deps.push({ t: Math.round(t), bus: b.id, plate: b.plate || '' });
            if (this.d.deps.length > 6000) this.d.deps.splice(0, this.d.deps.length - 6000);
            const ea = this.atGarage[b.id];
            delete this.atGarage[b.id];
            if (ea && t - ea > 0 && t - ea < 3 * 3600) { this.d.turn.push(Math.round(t - ea)); this.d.turn.splice(0, Math.max(0, this.d.turn.length - 300)); }
            changed = true;
          }
        }
        // 귀로 구간 정거장당 시간
        if (p && seq > p.seq && this.isReturn(b) && this.isReturn(p)) {
          const dtm = now - p.since;
          if (dtm > 0 && dtm < 900) { this.d.per.push([Math.round(dtm), seq - p.seq]); this.d.per.splice(0, Math.max(0, this.d.per.length - 300)); changed = true; }
        }
        if (p && p.seq === seq) Object.assign(p, { last: now, plate: b.plate, stop: b.stop, dir: b.dir });
        else this.live[b.id] = { seq, dir: b.dir, plate: b.plate, stop: b.stop, first: p ? p.first : now, last: now, since: now };
      }
      for (const id of Object.keys(this.live)) {
        if (seen.has(id)) continue;
        const p = this.live[id]; delete this.live[id];
        if (p.seq >= n - 4 && !this.atGarage[id]) this.atGarage[id] = p.last + (n - p.seq) * this.perStop();
      }
      // 실측(2026-12-16): 돌아온 버스는 차고지 직전 '인천대학교공과대학(77번)'에 도착한 채
      // 사라지지 않고 몇 분씩 머문다. 끝에서 2정거장 안에 들어오면 그때를 차고지 도착으로 본다.
      for (const [id, p] of Object.entries(this.live)) {
        if (this.isReturn(p) && p.seq >= n - 2 && !this.atGarage[id]) this.atGarage[id] = p.since + (n - p.seq) * 45;
      }
      for (const id of Object.keys(this.atGarage)) if (now - this.atGarage[id] > 4 * 3600) delete this.atGarage[id];
      return changed;
    }

    predict(now, cfg) {
      const n = this.n, ps = this.perStop(), ta = this.turnaround(), tsd = this.turnaroundSd(), lag = cfg.lag * 60;
      const { slots } = this.slots(now);
      const mid = midnight(now);
      const today = this.d.deps.filter(e => e.t >= mid).map(e => e.t);
      const sched = [];
      for (const s of slots) {
        const t = mid + s.min * 60;
        if (t < now - 300) continue;
        if (today.some(d => Math.abs(t - d) < 360)) continue;
        sched.push({ id: 's' + Math.floor(s.min), t, spread: s.spread * 60 + 30, src: 'sched', plate: '', note: `학습 시간표 (${s.days}일 관측)` });
      }
      const live = [];
      for (const [id, b] of Object.entries(this.live)) {
        const seq = b.seq;
        if (seq < this.ours && !this.isReturn(b)) {
          // 실측: 운행을 마친 차도 차고지(1번)에 잠깐 잡혔다가 사라진다. 그래서 여기 있는 차는
          // '곧 출발할 수도 있는 차'일 뿐이고, 공과대학(2번)을 지나야 출발로 확정한다.
          const near = sched.filter(x => x.t - now >= 0 && x.t - now < 900);
          const t = near.length ? Math.max(now + lag, near[0].t) : now + lag;
          live.push({ id: 'g' + id, t, spread: near.length ? 150 : 90, src: 'garage', plate: b.plate, note: '차고지에 있음 · 출발 시각은 미정' });
        } else if (this.isReturn(b) && seq < n - 2) {
          const rem = n - seq, t = now + rem * ps + ta;
          const sp = Math.sqrt((0.12 * rem * ps) ** 2 + tsd ** 2 + 60 ** 2);
          live.push({ id: 'l' + id, t, spread: sp, src: 'live', plate: b.plate, note: `돌아오는 중 · ${b.stop || seq + '번째 정류장'} (남은 ${rem}정거장)` });
        }
      }
      for (const [id, ea] of Object.entries(this.atGarage)) {
        if (this.live[id] && !(this.isReturn(this.live[id]) && this.live[id].seq >= n - 2)) continue;
        const t = ea + ta;
        if (t > now - 120) live.push({ id: 'w' + id, t, spread: Math.sqrt(tsd ** 2 + 3600), src: 'garage', plate: this.live[id] ? this.live[id].plate : '', note: '차고지 도착 · 다시 나올지는 불확실 (회차 추정)', blend: true });
      }
      const used = new Set();
      for (const L of live) {
        let best = null;
        for (const s of sched) {
          if (used.has(s.id) || Math.abs(s.t - L.t) > 420) continue;
          if (!best || Math.abs(s.t - L.t) < Math.abs(best.t - L.t)) best = s;
        }
        if (best) {
          used.add(best.id);
          if (L.src === 'live' || L.blend || L.spread > 100) {
            const wl = 1 / L.spread ** 2, ws = 1 / best.spread ** 2;
            L.t = (wl * L.t + ws * best.t) / (wl + ws);
            L.spread = Math.sqrt(1 / (wl + ws));
          }
          L.src += '+sched';
        }
      }
      const cands = live.concat(sched.filter(s => !used.has(s.id))).sort((a, b) => a.t - b.t);
      const out = [];
      for (const x of cands) {
        if (out.length && x.t - out[out.length - 1].t < 90 && !/^(live|garage)/.test(x.src)) continue;
        out.push(x);
      }
      // 운행 시간 밖(막차 뒤, 첫차 전)의 후보는 버린다 — 막차 뒤 돌아온 차는 다시 나가지 않는다
      const first = cfg.first ?? SERVICE.first, last = cfg.last ?? SERVICE.last;
      const inService = x => { const m = (x.t - mid) / 60; return m >= first - 10 && m <= last + 5; };
      const kept = out.filter(inService);
      out.length = 0; out.push(...kept);
      const walk = cfg.walk * 60, wait = cfg.wait * 60;
      for (const x of out) {
        x.safety = Math.min(0.5 * x.spread, 120);   // 놓치지 않게 오차의 절반(최대 2분) 일찍
        x.leave = Math.round(x.t - x.safety - walk - wait);
        x.catchable = x.t - now >= walk - 30;
        x.t = Math.round(x.t);
        x.spreadMin = Math.round(x.spread / 6) / 10;
      }
      return out.slice(0, 6);
    }

    wasSent(kind, t, now) { return this.sent.some(([k, tt, ts]) => k === kind && Math.abs(tt - t) < 300 && now - ts < 1800); }

    // 알림이 켜져 있을 때 보낼 이벤트 목록을 돌려준다
    alerts(cands, now, cfg, watchUntil) {
      const evs = [];
      const emit = (kind, title, body, t) => { evs.push({ id: now + kind, kind, title, body, ts: now }); this.sent.push([kind, t, now]); this.sent = this.sent.slice(-60); };
      if (now > watchUntil) return { evs, off: false };
      const nowMin = (now - midnight(now)) / 60, last = cfg.last ?? SERVICE.last;
      if (nowMin > last + 5 && !Object.keys(this.goT).length) {
        evs.push({ id: now + 'off', kind: 'off', title: '오늘 운행이 끝났어요', body: `막차(${hhmm(midnight(now) + last * 60)})가 지나서 알림을 껐어요.`, ts: now });
        return { evs, off: true };
      }
      // '지금 출발'을 보낸 버스가 정류장을 지나고 3분 뒤 자동 종료
      const gts = Object.values(this.goT);
      if (gts.length && gts.every(t => now - t > 180)) {
        this.goT = {};
        evs.push({ id: now + 'off', kind: 'off', title: '알림을 껐어요', body: '버스가 지나갔어요. 다음에 다시 켜 주세요.', ts: now });
        return { evs, off: true };
      }
      const target = cands.find(x => x.catchable);
      if (!target) return { evs, off: false };
      if (gts.length && !this.goT[target.id] && gts.every(t => Math.abs(target.t - t) > 300)) return { evs, off: false };
      const lead = target.leave - now;
      const when = `${hhmm(target.t)} 공과대학 정류장 도착 예상 (±${target.spreadMin}분)`;
      if (lead > 30 && lead <= cfg.prep * 60 && !this.wasSent('prep', target.t, now)) emit('prep', `${Math.ceil(lead / 60)}분 뒤 출발 준비`, when, target.t);
      if (lead <= 0 && !this.wasSent('go', target.t, now)) {
        const w = Math.max(0, (target.t - now - cfg.walk * 60) / 60);
        emit('go', '지금 9호관에서 출발하세요!', `${when} · 걸어서 ${cfg.walk}분, 대기 약 ${w.toFixed(0)}분`, target.t);
        this.goT[target.id] = target.t;
      }
      const g = this.goT[target.id];
      if (g && target.t - g >= 180 && !this.wasSent('late', target.t, now)) {
        emit('late', '버스가 늦어지고 있어요', `${hhmm(target.t)}로 밀렸어요. 천천히 가도 돼요.`, target.t);
        this.goT[target.id] = target.t;
      }
      return { evs, off: false };
    }
  }

  // ───── 데이터 소스 ─────
  const enc = k => (k.includes('%') ? k : encodeURIComponent(k.trim()));
  const URLS = {
    inLoc: 'https://apis.data.go.kr/6280000/busLocationService/getBusRouteLocation',
    inRoute: 'https://apis.data.go.kr/6280000/busRouteService/getBusRouteSectionList',
    tgLoc: 'https://apis.data.go.kr/1613000/BusLcInfoInqireService/getRouteAcctoBusLcList',
    tgRoute: 'https://apis.data.go.kr/1613000/BusRouteInfoInqireService/getRouteAcctoThrghSttnList',
  };
  const INCHEON_IDS = ['165000150', '365000150'];
  const TAGO_IDS = ['ICB165000150', 'ICB365000150'];

  class ApiError extends Error {}

  function keyError(msg) {
    const m = {
      SERVICE_KEY_IS_NOT_REGISTERED_ERROR: '등록되지 않은 인증키예요. Decoding 키인지, 활용신청이 승인됐는지 확인해 주세요 (승인 직후 1시간쯤 걸릴 수 있어요).',
      LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS_ERROR: '오늘 API 호출 한도를 넘었어요.',
      SERVICE_ACCESS_DENIED_ERROR: '이 API에 대한 활용신청이 필요해요.',
      NO_OPENAPI_SERVICE_ERROR: 'API 주소가 바뀌었거나 폐기됐어요.',
      HTTP_ERROR: '인증키는 통과했는데 인천시 쪽 서버가 오류를 돌려줘요(HTTP_ERROR). 키 문제가 아니라 제공기관 서버 문제라 잠시 뒤 다시 시도해 주세요.',
    };
    return m[msg] || msg;
  }

  function xmlRecords(text, marker, DOMParserImpl) {
    const doc = new DOMParserImpl().parseFromString(text, 'text/xml');
    const err = doc.getElementsByTagName('errMsg')[0] || doc.getElementsByTagName('returnAuthMsg')[0];
    if (err && err.textContent && !/NORMAL/i.test(err.textContent)) {
      const raw = (doc.getElementsByTagName('errMsg')[0] || err).textContent.trim();
      throw new ApiError(keyError(raw));
    }
    const recs = [];
    const all = doc.getElementsByTagName('*');
    for (let i = 0; i < all.length; i++) {
      const el = all[i], kids = Array.from(el.childNodes).filter(c => c.nodeType === 1);
      if (kids.length && kids.some(k => k.nodeName === marker)) {
        const o = {}; for (const k of kids) o[k.nodeName] = (k.textContent || '').trim(); recs.push(o);
      }
    }
    if (!recs.length) {
      const rc = doc.getElementsByTagName('resultCode')[0], rm = doc.getElementsByTagName('resultMsg')[0];
      const code = rc ? rc.textContent.trim() : '', msg = rm ? rm.textContent.trim() : '';
      if (code && !['0', '00'].includes(code) && !/없/.test(msg)) throw new ApiError(`API 오류 ${code}: ${msg}`);
    }
    return recs;
  }

  function tagoItems(text) {
    if (text.trim().startsWith('<')) { const m = text.match(/<errMsg>([^<]+)/); throw new ApiError(m ? keyError(m[1].trim()) : 'TAGO 응답 형식 오류'); }
    const j = JSON.parse(text);
    if (j.OpenAPI_ServiceResponse) throw new ApiError(keyError(j.OpenAPI_ServiceResponse.cmmMsgHeader.errMsg));
    const r = j.response || {}, h = r.header || {};
    if (h.resultCode && !['00', '0'].includes(String(h.resultCode))) throw new ApiError(`TAGO 오류 ${h.resultCode}: ${h.resultMsg}`);
    const items = (r.body || {}).items;
    if (!items) return [];
    const it = items.item || [];
    return Array.isArray(it) ? it : [it];
  }

  // fetchText(url) -> Promise<string>; 결과 {source, routeId, buses}
  function makeSources(key, fetchText, DOMParserImpl) {
    const inLoc = async id => (xmlRecords(await fetchText(`${URLS.inLoc}?serviceKey=${enc(key)}&pageNo=1&numOfRows=100&routeId=${id}`), 'BUSID', DOMParserImpl))
      .map(r => ({ id: r.BUSID, plate: r.BUS_NUM_PLATE || r.BUSID, seq: parseInt(r.LATEST_STOPSEQ, 10), stop: r.LATEST_STOP_NAME || '',
        dir: r.DIRCD === '1' ? 1 : r.DIRCD === '0' ? 0 : null }))
      .filter(b => b.seq > 0);
    const inRoute = async id => (xmlRecords(await fetchText(`${URLS.inRoute}?serviceKey=${enc(key)}&pageNo=1&numOfRows=300&routeId=${id}`), 'BSTOPSEQ', DOMParserImpl))
      .map(r => [parseInt(r.BSTOPSEQ, 10), r.BSTOPNM]).sort((a, b) => a[0] - b[0]).map(x => x[1]);
    const tgLoc = async id => tagoItems(await fetchText(`${URLS.tgLoc}?serviceKey=${enc(key)}&cityCode=23&routeId=${id}&numOfRows=100&pageNo=1&_type=json`))
      .map(r => ({ id: String(r.vehicleno), plate: String(r.vehicleno), seq: parseInt(r.nodeord, 10), stop: r.nodenm || '', dir: null }))
      .filter(b => b.seq > 0);
    const tgRoute = async id => tagoItems(await fetchText(`${URLS.tgRoute}?serviceKey=${enc(key)}&cityCode=23&routeId=${id}&numOfRows=300&pageNo=1&_type=json`))
      .sort((a, b) => a.nodeord - b.nodeord).map(r => r.nodenm);
    return { inLoc, inRoute, tgLoc, tgRoute };
  }

  // 처음 연결할 때 어떤 출처·노선ID가 맞는지 찾는다 (노선 정류장 목록이 나오는 쪽)
  async function detect(key, fetchText, DOMParserImpl, provider) {
    const S = makeSources(key, fetchText, DOMParserImpl);
    const tries = [];
    if (provider !== 'tago') for (const id of INCHEON_IDS) tries.push(['incheon', id, S.inRoute, S.inLoc]);
    if (provider !== 'incheon') for (const id of TAGO_IDS) tries.push(['tago', id, S.tgRoute, S.tgLoc]);
    const errs = new Map();   // API 이름 -> 메시지
    const note = (name, e) => errs.set(name, /등록되지 않은 인증키/.test(e.message) ? '활용신청 전이거나 승인 대기 중' : e.message);
    let locOk = null;
    for (const [src, id, route, loc] of tries) {
      const nm = src === 'incheon' ? '인천 ' : 'TAGO ';
      try {
        const stops = await route(id);
        if (stops.length >= 20) return { source: src, routeId: id, stops };
      } catch (e) { note(nm + '노선조회', e); }
      try { // 노선 API를 신청 안 했어도 위치 API만으로 쓸 수 있다
        const b = await loc(id);
        if (b.length) return { source: src, routeId: id, stops: null };
        if (!locOk) locOk = { source: src, routeId: id, stops: null };  // 응답은 정상, 지금 운행 차만 없음
      } catch (e) { note(nm + '위치정보', e); }
    }
    // 위치 API가 정상 응답했는데 차가 0대면(밤 등) 첫 번째로 응답한 쪽으로 연결해 둔다
    if (locOk) return locOk;
    const lines = [...errs].map(([k, v]) => `${k}: ${v}`);
    throw new ApiError(lines.join(' / ') || '1301번 노선을 찾지 못했어요.');
  }

  async function fetchBuses(key, fetchText, DOMParserImpl, conn) {
    const S = makeSources(key, fetchText, DOMParserImpl);
    return conn.source === 'tago' ? S.tgLoc(conn.routeId) : S.inLoc(conn.routeId);
  }

  // ───── 데모(가상 1301) ─────
  function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
  class Demo {
    constructor() {
      const r = rng(1301); this.slots = []; let m = 300;
      const steps = [20, 22, 24, 26, 28, 30];
      while (m <= 22 * 60 + 30) { this.slots.push(m + (r() * 6 - 3)); m += steps[Math.floor(r() * steps.length)]; }
      this.per = 70;
    }
    stopTimes(mid) { const r = rng(Math.floor(mid / 86400)); return this.slots.map(s => mid + s * 60 + (r() * 240 - 120)); }
    buses(now) {
      const out = [], trip = STOPS.length * this.per;
      for (const mid of [midnight(now) - 86400, midnight(now)]) {
        this.stopTimes(mid).forEach((ts, k) => {
          const dep = ts - 60;
          if (dep <= now && now < dep + trip) {
            const seq = Math.min(STOPS.length, 1 + Math.floor((now - dep) / this.per)), car = k % 5;
            out.push({ id: 'demo' + car, plate: '인천70자' + (3101 + car), seq, stop: STOPS[seq - 1], dir: seq >= 40 ? 1 : 0 });
          }
        });
      }
      return out;
    }
    seed(eng, now) {
      const r = rng(7);
      for (let back = 1; back <= 14; back++) {
        const mid = midnight(now) - back * 86400;
        for (const t of this.stopTimes(mid)) if (daytype(t) === daytype(now) || r() < 0.3) eng.d.deps.push({ t: Math.round(t + r() * 80 - 40), bus: 'hist', plate: '' });
      }
      eng.d.turn = Array.from({ length: 6 }, () => Math.round((26 + r() * 6) * 60));
      eng.d.per = Array.from({ length: 20 }, () => [Math.round(62 + r() * 16), 1]);
    }
  }

  const api = { Engine, Demo, STOPS, DEFAULTS, SERVICE, detect, fetchBuses, xmlRecords, tagoItems, ApiError, hhmm, midnight, daytype, median };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.B1301 = api;
})(typeof self !== 'undefined' ? self : this);
