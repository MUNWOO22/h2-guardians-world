/* H2 가디언즈 - Supabase adapter
   The 3D world page was written against claude.ai's artifact runtime (window.claude.use('db'|'user'|'room')).
   This file provides the same small API on top of Supabase so the page runs unchanged on any static host:
     db   -> table public.docs (path, data) with row-level security (see supabase/schema.sql)
     user -> Supabase anonymous sign-in; admin = row in public.app_admins
     room -> Supabase Realtime presence + broadcast on one channel
   Only the publishable/anon key is used in the browser. */
(function(){
  'use strict';
  var cfg = window.H2_CONFIG || {};
  var configured = !!(cfg.SUPABASE_URL && cfg.SUPABASE_PUBLISHABLE_KEY && cfg.SUPABASE_URL.indexOf('YOUR_PROJECT') < 0 && window.supabase && window.supabase.createClient);
  var sb = configured ? window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_PUBLISHABLE_KEY, { auth: { persistSession: true, autoRefreshToken: true } }) : null;
  if (sb && sb.auth && sb.auth.onAuthStateChange) sb.auth.onAuthStateChange(function(ev, session){ if (session && session.access_token && sb.realtime && sb.realtime.setAuth) { try { sb.realtime.setAuth(session.access_token); } catch (e) {} } });

  /* ---------- auth ---------- */
  var authP = null;
  function auth(){
    if (!sb) return Promise.resolve(null);
    if (!authP) authP = (async function(){
      try {
        var s = await sb.auth.getSession();
        var u = s && s.data && s.data.session && s.data.session.user;
        if (!u) { var r = await sb.auth.signInAnonymously(); if (r.error) throw r.error; u = r.data.user; }
        try { var s2 = await sb.auth.getSession(); var tok = s2 && s2.data && s2.data.session && s2.data.session.access_token; if (tok && sb.realtime && sb.realtime.setAuth) sb.realtime.setAuth(tok); } catch (e) {}
        return u || null;
      } catch (e) { console.warn('[H2] 로그인 실패:', e && e.message); return null; }
    })();
    return authP;
  }

  /* ---------- db ---------- */
  var listeners = []; // {prefix|path, fn}
  var changesChannel = null;
  function depth(p){ return p.split('/').length; }
  function snapDoc(path, row){ var d = row ? row.data : undefined; return { id: path.split('/').pop(), exists: !!row, data: function(){ return d ? JSON.parse(JSON.stringify(d)) : undefined; }, metadata: { fromCache: false, hasPendingWrites: false } }; }
  async function fetchDoc(path){ var r = await sb.from('docs').select('path,data').eq('path', path).maybeSingle(); if (r.error) throw r.error; return r.data; }
  async function fetchColl(coll){
    var r = await sb.from('docs').select('path,data').like('path', coll.replace(/[%_]/g, '\\$&') + '/%').limit(1000);
    if (r.error) throw r.error;
    var want = depth(coll) + 1;
    return (r.data || []).filter(function(x){ return depth(x.path) === want; });
  }
  var pollTimer = null;
  function ensurePoll(){ if (pollTimer) return; pollTimer = setInterval(function(){ if (document.visibilityState === 'visible') listeners.forEach(function(l){ l.refresh(); }); }, 5000); }
  function ensureChanges(){
    ensurePoll();
    if (changesChannel) return;
    changesChannel = sb.channel('h2-docs-changes')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'docs' }, function(ev){
        var p = (ev.new && ev.new.path) || (ev.old && ev.old.path) || '';
        listeners.forEach(function(l){ if (p === l.key || (l.coll && p.indexOf(l.key + '/') === 0) || !p) l.refresh(); });
      })
      .subscribe();
  }
  function err(e){ return { code: 'unavailable', message: (e && e.message) || String(e) }; }
  function docRef(path){
    return {
      id: path.split('/').pop(), path: path,
      get: async function(){ return snapDoc(path, await fetchDoc(path)); },
      set: async function(data){ var u = await auth(); var r = await sb.from('docs').upsert({ path: path, data: data, owner: u && u.id, updated_at: new Date().toISOString() }); if (r.error) throw err(r.error); refreshLocal(path); },
      update: async function(data){ var cur = await fetchDoc(path); var merged = Object.assign({}, cur ? cur.data : {}, data); return this.set(merged); },
      delete: async function(){ var r = await sb.from('docs').delete().eq('path', path); if (r.error) throw err(r.error); refreshLocal(path); },
      onSnapshot: function(next, onErr){
        var l = { key: path, coll: false, refresh: function(){ fetchDoc(path).then(function(row){ next(snapDoc(path, row)); }, function(e){ onErr && onErr(err(e)); }); } };
        listeners.push(l); ensureChanges(); l.refresh();
        return function(){ listeners = listeners.filter(function(x){ return x !== l; }); };
      },
      collection: function(sub){ return collRef(path + '/' + sub); }
    };
  }
  function collRef(coll){
    return {
      path: coll,
      doc: function(id){ return docRef(coll + '/' + id); },
      add: async function(data){ var id = Math.random().toString(36).slice(2, 12); var d = docRef(coll + '/' + id); await d.set(data); return d; },
      get: async function(){ var rows = await fetchColl(coll); var docs = rows.map(function(x){ return snapDoc(x.path, x); }); return { docs: docs, size: docs.length, empty: !docs.length, docChanges: function(){ return []; }, metadata: {} }; },
      onSnapshot: function(next, onErr){
        var l = { key: coll, coll: true, refresh: function(){ fetchColl(coll).then(function(rows){ var docs = rows.map(function(x){ return snapDoc(x.path, x); }); next({ docs: docs, size: docs.length, empty: !docs.length, docChanges: function(){ return []; }, metadata: {} }); }, function(e){ onErr && onErr(err(e)); }); } };
        listeners.push(l); ensureChanges(); l.refresh();
        return function(){ listeners = listeners.filter(function(x){ return x !== l; }); };
      }
    };
  }
  function refreshLocal(path){ listeners.forEach(function(l){ if (path === l.key || (l.coll && path.indexOf(l.key + '/') === 0)) l.refresh(); }); }
  var db = { doc: docRef, collection: collRef };

  /* ---------- user ---------- */
  var adminP = null;
  function isAdmin(){
    if (!adminP) adminP = (async function(){ var u = await auth(); if (!u) return false; var r = await sb.from('app_admins').select('user_id').eq('user_id', u.id).maybeSingle(); return !!(r && r.data); })();
    return adminP;
  }
  var user = {
    id: async function(){ var u = await auth(); return u ? u.id : null; },
    isOwner: isAdmin, canEdit: isAdmin,
    can: async function(){ return !!(await auth()); },
    me: async function(){ var u = await auth(); var a = await isAdmin(); return { id: u ? u.id : null, name: '', avatarUrl: '', color: '#3fe0ff', email: null, isOwner: a, canEdit: a }; },
    name: async function(){ return ''; }, avatarUrl: async function(){ return null; }, email: async function(){ return null; },
    profiles: async function(ids){ var o = {}; [].concat(ids || []).forEach(function(id){ o[id] = { id: id, name: '', avatarUrl: '', color: '#3fe0ff', email: null, isMe: false, guest: false }; }); return o; },
    search: async function(){ return []; }
  };

  /* ---------- room ----------
     Supabase limits how often presence can change, so a moving character must not re-track on every step.
     Supabase cuts a client off (ClientPresenceRateLimitReached) when it tracks too often, and the
     others then stop seeing it. So: identity changes (hero) track at most every 4 s, a moving
     character refreshes its presence snapshot at most every 20 s, and live positions go through
     broadcast 'pos' messages that are merged into what peers() returns. A watchdog rejoins the
     channel with back-off if it drops. */
  var tabId = Math.random().toString(36).slice(2, 10);
  var roomCh = null, myPresence = {}, peerHandlers = [], topicHandlers = {}, joined = null, lastPeers = [], liveUser = null;
  var livePos = {};         // peer key -> latest {x,z,r} from broadcast
  var trackTimer = null, lastTrack = 0, rejoinT = null, backoff = 2000;
  var ID_GAP = 4000, MOVE_GAP = 20000;
  var MOVE_KEYS = { x: 1, z: 1, r: 1 };
  function buildPeers(){
    var st = roomCh ? roomCh.presenceState() : {}; var out = [];
    Object.keys(st).forEach(function(key){ var metas = st[key] || []; var m = metas[metas.length - 1] || {};
      var pr = Object.assign({}, m.p || {}, livePos[key] || {});
      out.push({ peer: key, by: m.by || null, isMe: key === tabId, sameTab: key === tabId, kind: 'viewer', guest: false, presence: pr, updatedAt: m.t || 0 }); });
    Object.keys(livePos).forEach(function(k){ if (!st[k]) delete livePos[k]; });
    return out;
  }
  function firePeers(){ lastPeers = buildPeers(); peerHandlers.forEach(function(h){ try { h({ peers: lastPeers, joined: [], left: [], updated: [] }); } catch (e) {} }); }
  function doTrack(){ if (!roomCh || !liveUser) return; lastTrack = Date.now(); trackTimer = null; try { roomCh.track({ by: liveUser.id, p: myPresence, t: lastTrack }); } catch (e) {} }
  function scheduleTrack(identity){ var gap = identity ? ID_GAP : MOVE_GAP, since = Date.now() - lastTrack;
    if (since >= gap) { clearTimeout(trackTimer); doTrack(); return; }
    if (identity) { clearTimeout(trackTimer); trackTimer = setTimeout(doTrack, gap - since); }
    else if (!trackTimer) trackTimer = setTimeout(doTrack, gap - since); }
  function rejoin(u){ if (rejoinT) return; var old = roomCh; roomCh = null;
    rejoinT = setTimeout(function(){ rejoinT = null; try { if (old) sb.removeChannel(old); } catch (e) {} subscribeRoom(u); }, backoff);
    backoff = Math.min(backoff * 2, 30000); }
  setInterval(function(){ if (liveUser && joined && !rejoinT && (!roomCh || roomCh.state === 'closed' || roomCh.state === 'errored')) rejoin(liveUser); }, 10000);
  function subscribeRoom(u){
    return new Promise(function(res){
      roomCh = sb.channel(cfg.ROOM_NAME || 'h2-guardians-world', { config: { presence: { key: tabId }, broadcast: { self: false } } });
      roomCh.on('presence', { event: 'sync' }, firePeers);
      roomCh.on('broadcast', { event: 'pos' }, function(ev){ var p = ev.payload || {}; if (!p.peer || p.peer === tabId) return; livePos[p.peer] = { x: +p.x, z: +p.z, r: +p.r }; firePeers(); });
      roomCh.on('broadcast', { event: 'msg' }, function(ev){ var p = ev.payload || {}; var hs = topicHandlers[p.topic] || []; hs.forEach(function(h){ try { h({ topic: p.topic, data: p.data, peer: p.peer, by: p.by || null, isMe: false, sameTab: false, kind: 'viewer', guest: false }); } catch (e) {} }); });
      var done = false;
      roomCh.subscribe(function(status){
        if (status === 'SUBSCRIBED') { backoff = 2000; if (Date.now() - lastTrack >= ID_GAP) doTrack(); else scheduleTrack(true); if (!done) { done = true; res(u); } }
        if ((status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') && done) rejoin(u);
      });
      setTimeout(function(){ if (!done) { done = true; res(u); } }, 8000);
    });
  }
  function joinRoom(){
    if (joined) return joined;
    joined = (async function(){ var u = await auth(); if (!u) return null; liveUser = u; await subscribeRoom(u); return u; })();
    return joined;
  }
  var room = {
    emit: async function(topic, data){ var u = await joinRoom(); if (!u || !roomCh) return; await roomCh.send({ type: 'broadcast', event: 'msg', payload: { topic: topic, data: data, peer: tabId, by: u.id } }); },
    on: function(topic, h){ (topicHandlers[topic] = topicHandlers[topic] || []).push(h); return function(){ topicHandlers[topic] = (topicHandlers[topic] || []).filter(function(x){ return x !== h; }); }; },
    presence: async function(patch){
      var onlyMove = true;
      Object.keys(patch || {}).forEach(function(k){ if (patch[k] === null) delete myPresence[k]; else myPresence[k] = patch[k]; if (!MOVE_KEYS[k]) onlyMove = false; });
      var u = await joinRoom(); if (!u || !roomCh) return;
      if (onlyMove) { if (roomCh.state === 'joined') try { roomCh.send({ type: 'broadcast', event: 'pos', payload: { peer: tabId, x: myPresence.x, z: myPresence.z, r: myPresence.r } }); } catch (e) {} scheduleTrack(false); }
      else scheduleTrack(true);
    },
    peers: function(){ return lastPeers; },
    onPeers: function(h){ peerHandlers.push(h); return function(){ peerHandlers = peerHandlers.filter(function(x){ return x !== h; }); }; }
  };

  /* ---------- window.claude ---------- */
  window.claude = {
    use: async function(name){
      if (!sb) return null;
      var u = await auth(); if (!u) return null;
      if (name === 'db') return db;
      if (name === 'user') return user;
      if (name === 'room') { await joinRoom(); return room; }
      return null;
    }
  };

  /* ---------- #whoami: shows this browser's user id (to register the first admin) ---------- */
  if (location.hash === '#whoami') {
    auth().then(function(u){
      var d = document.createElement('div');
      d.style.cssText = 'position:fixed;left:12px;right:12px;bottom:12px;z-index:99;background:#0d2547;color:#eef4ff;border:2px solid #3fe0ff;border-radius:12px;padding:12px;font:14px system-ui;word-break:break-all';
      d.textContent = u ? ('내 사용자 ID: ' + u.id + '  (supabase/admin.sql 에 넣어 관리자로 등록하세요)') : 'Supabase에 연결하지 못했어요. config.js와 익명 로그인 설정을 확인해 주세요.';
      document.body.appendChild(d);
    });
  }
  if (!sb) console.warn('[H2] config.js에 Supabase URL과 공개 키를 넣으면 저장·동시접속이 켜집니다. 지금은 이 기기 저장 모드로 실행됩니다.');
})();
