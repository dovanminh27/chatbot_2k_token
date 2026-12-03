import Head from 'next/head';
import { useEffect, useRef, useState } from 'react';
import { createClient } from '@supabase/supabase-js';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { MODEL, TOKEN_LIMIT } from '../lib/constants.js';

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const publishable = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
const configured = Boolean(url && publishable && !url.includes('your-project'));
let authClient;
function supabase() {
  if (!authClient && configured) authClient = createClient(url, publishable);
  return authClient;
}

function Icon({ name, ...props }) {
  const paths = {
    plus: 'M12 5v14M5 12h14', search: 'M21 21l-4.4-4.4M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
    chat: 'M21 11.5a8.5 8.5 0 0 1-8.5 8.5H4l-2 2V11.5a9.5 9.5 0 0 1 19 0Z',
    key: 'M14 8a5 5 0 1 0-4.5 5L12 15h3v3h3v3h3v-5l-7-7',
    download: 'M12 3v12m-5-5 5 5 5-5M5 16v5h14v-5',
    refresh: 'M20 7v5h-5M4 17v-5h5M19 12a7 7 0 0 0-12-5M5 12a7 7 0 0 0 12 5',
    send: 'm5 12 7-7 7 7M12 5v15', menu: 'M4 6h16M4 12h16M4 18h16',
    close: 'm6 6 12 12M6 18 18 6', logout: 'M9 4H4v16h5m5-12 4 4-4 4m-5-4h13'
  };
  return <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}><path d={paths[name] || paths.chat} /></svg>;
}

function Modal({ title, close, children }) {
  const ref = useRef();
  useEffect(() => { ref.current.showModal(); return () => ref.current?.close(); }, []);
  return <dialog ref={ref} onCancel={event => { event.preventDefault(); close(); }}>
    <div className="modal-head"><h2>{title}</h2><button className="icon-button" onClick={close} aria-label="Đóng"><Icon name="close" /></button></div>{children}
  </dialog>;
}

function CopyBlock({ children }) {
  const ref = useRef();
  const [label, setLabel] = useState('Sao chép');
  return <div className="code-block"><button onClick={async () => {
    try { await navigator.clipboard.writeText(ref.current.innerText); setLabel('Đã sao chép'); }
    catch { setLabel('Hãy chọn và sao chép thủ công'); }
  }}>{label}</button><pre ref={ref}>{children}</pre></div>;
}

function authMessage(error) {
  const messages = {
    invalid_credentials: 'Email hoặc mật khẩu chưa đúng.', user_already_exists: 'Email này đã có tài khoản. Hãy đăng nhập.',
    weak_password: 'Mật khẩu chưa đủ mạnh. Hãy dùng ít nhất 8 ký tự.', email_not_confirmed: 'Tài khoản cần xác minh email. Chủ app cần kiểm tra cấu hình Confirm email.',
    over_request_rate_limit: 'Đăng nhập quá nhiều lần. Vui lòng chờ một chút rồi thử lại.',
    over_email_send_rate_limit: 'Đăng ký đang yêu cầu gửi email. Chủ app cần tắt Confirm email theo hướng dẫn triển khai.',
    signup_disabled: 'Chủ app đang tắt đăng ký tài khoản mới.'
  };
  return messages[error?.code] || 'Không kết nối được dịch vụ tài khoản. Kiểm tra mạng hoặc trạng thái Supabase rồi thử lại.';
}

export default function Home() {
  const [user, setUser] = useState(null), [authReady, setAuthReady] = useState(false);
  const [signup, setSignup] = useState(false), [authBusy, setAuthBusy] = useState(false);
  const [sessions, setSessions] = useState([]), [selected, setSelected] = useState(null), [record, setRecord] = useState(null);
  const [search, setSearch] = useState(''), [drafts, setDrafts] = useState({});
  const [keys, setKeys] = useState([]), [keyInput, setKeyInput] = useState('');
  const [notice, setNotice] = useState(null), [working, setWorking] = useState(false), [sending, setSending] = useState(false);
  const [modal, setModal] = useState(null), [exportIds, setExportIds] = useState([]), [mobile, setMobile] = useState(false);
  const generation = useRef(0), currentId = useRef(null), previousUser = useRef(null);
  const loadingRequest = useRef(0), rotation = useRef({ next: 0, cooldowns: {} });
  const messagesEnd = useRef(null);
  const [keyMeta, setKeyMeta] = useState(null);
  const draft = drafts[selected] || '';
  const state = record?.session;
  const remaining = TOKEN_LIMIT - (state?.used_tokens || 0);

  useEffect(() => {
    if (record?.messages.length || sending) messagesEnd.current?.scrollIntoView({ block: 'end' });
  }, [record?.session.id, record?.messages.length, sending]);

  useEffect(() => {
    if (!configured) { setAuthReady(true); return; }
    const client = supabase();
    const update = session => {
      const identity = session?.user?.id || null;
      if (previousUser.current !== identity) {
        let restored = [];
        try {
          if (previousUser.current) sessionStorage.removeItem('olpai.keys.' + previousUser.current);
          const saved = identity && JSON.parse(sessionStorage.getItem('olpai.keys.' + identity));
          if (Array.isArray(saved)) restored = saved.filter(key => typeof key === 'string' && /^[A-Za-z0-9._-]{20,512}$/.test(key)).slice(0, 10);
        } catch { /* Browser storage may be unavailable. */ }
        previousUser.current = identity; generation.current++; loadingRequest.current++;
        setKeys(restored); setDrafts({}); setSessions([]); setRecord(null); setSelected(null); currentId.current = null;
        setNotice(null); setModal(null); setKeyInput(''); setSearch(''); setSending(false); setWorking(false);
        rotation.current = { next: 0, cooldowns: {} }; setKeyMeta(null);
      }
      setUser(session?.user || null); setAuthReady(true);
    };
    client.auth.getSession().then(({ data }) => update(data.session)).catch(() => { setAuthReady(true); });
    const { data } = client.auth.onAuthStateChange((_event, session) => update(session));
    return () => data.subscription.unsubscribe();
  }, []);

  function updateKeys(next) {
    setKeys(next);
    try {
      sessionStorage.setItem('olpai.keys.' + user.id, JSON.stringify(next));
    } catch {
      setNotice({ kind: 'error', text: 'Trình duyệt chặn lưu key. Key chỉ dùng được đến khi tải lại trang.' });
    }
  }

  async function api(body) {
    const { data, error } = await supabase().auth.getSession();
    if (error || !data.session) throw Object.assign(new Error('Phiên đăng nhập đã hết hạn. Hãy đăng nhập lại.'), { code: 'AUTH_REQUIRED' });
    let response;
    try {
      response = await fetch('/api/chat', { method: 'POST', cache: 'no-store',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${data.session.access_token}` },
        body: JSON.stringify(body), signal: AbortSignal.timeout(290_000) });
    } catch {
      throw Object.assign(new Error('Mất kết nối với app. Bấm Làm mới để xem lượt gửi đã được lưu chưa; chưa gửi lại tự động.'), { checkHistory: true });
    }
    const payload = await response.json().catch(() => null);
    if (!payload) throw Object.assign(new Error('Máy chủ chưa trả kết quả hợp lệ. Bấm Làm mới để kiểm tra lịch sử.'), { checkHistory: true });
    if (!response.ok) throw Object.assign(new Error(payload.message || 'Không hoàn tất được yêu cầu.'), payload);
    return payload;
  }

  async function openChat(id, epoch = generation.current) {
    const request = ++loadingRequest.current;
    const previousId = currentId.current, previousRecord = record;
    setSelected(id); currentId.current = id; setMobile(false);
    if (previousId !== id) setRecord(null);
    try {
      const data = await api({ action: 'open', sessionId: id });
      if (epoch === generation.current && request === loadingRequest.current) setRecord(data);
    } catch (error) {
      if (epoch === generation.current && request === loadingRequest.current) {
        setSelected(previousId); currentId.current = previousId; setRecord(previousRecord);
      }
      throw error;
    }
  }

  async function loadList(epoch = generation.current) {
    const items = [];
    while (epoch === generation.current) {
      const data = await api({ action: 'list', offset: items.length });
      items.push(...data.sessions);
      if (data.sessions.length < 200) break;
    }
    if (epoch === generation.current) setSessions(items);
    return items;
  }

  useEffect(() => {
    if (!user) return;
    const epoch = generation.current;
    setWorking(true);
    loadList(epoch).then(async list => {
      if (epoch !== generation.current) return;
      if (list.length) await openChat(list[0].id, epoch);
    }).catch(error => { if (epoch === generation.current) setNotice({ kind: 'error', text: error.message }); })
      .finally(() => { if (epoch === generation.current) setWorking(false); });
  }, [user?.id]);

  async function task(work) {
    const epoch = generation.current;
    setWorking(true); setNotice(null);
    try { await work(epoch); }
    catch (error) { if (epoch === generation.current) setNotice({ kind: 'error', text: error.message }); }
    finally { if (epoch === generation.current) setWorking(false); }
  }

  function updateRotation(meta, map) {
    if (Number.isInteger(meta.nextKey) && map[meta.nextKey] !== undefined) rotation.current.next = map[meta.nextKey];
    for (const entry of meta.cooldowns || []) {
      if (map[entry.index] !== undefined) rotation.current.cooldowns[map[entry.index]] = Date.now() + entry.retryAfter * 1000;
    }
    if (meta.keyIndex != null) setKeyMeta(`Key ${map[meta.keyIndex] + 1} trả lời gần nhất`);
  }

  async function send(event) {
    event.preventDefault();
    if (sending || working || !selected || !draft.trim() || !keys.length || state?.status !== 'active') return;
    const epoch = generation.current, id = selected, text = draft;
    const map = keys.map((_, index) => index).filter(index => (rotation.current.cooldowns[index] || 0) <= Date.now());
    if (!map.length) { setNotice({ kind: 'error', text: 'Các key đang chờ quota. Xem thời gian chờ trong Quản lý API key rồi thử lại.' }); return; }
    const next = Math.max(0, map.findIndex(index => index >= rotation.current.next));
    setSending(true); setNotice(null);
    try {
      const data = await api({ action: 'send', sessionId: id, text, keys: map.map(index => keys[index]),
        nextKey: next, requestId: crypto.randomUUID() });
      if (epoch !== generation.current) return;
      updateRotation(data, map);
      setDrafts(current => ({ ...current, [id]: '' }));
      if (currentId.current === id) setRecord(data);
      await loadList(epoch);
    } catch (error) {
      if (epoch !== generation.current) return;
      updateRotation(error, map);
      setNotice({ kind: 'error', text: error.message });
      try {
        const latest = await api({ action: 'open', sessionId: id });
        if (epoch === generation.current && currentId.current === id) setRecord(latest);
        if (latest.session.status !== 'active' && !error.restoreDraft) setDrafts(current => ({ ...current, [id]: '' }));
        await loadList(epoch);
      } catch { /* Keep rendered history and draft if the database is unreachable. */ }
    } finally { if (epoch === generation.current) setSending(false); }
  }

  async function authenticate(event) {
    event.preventDefault(); setAuthBusy(true); setNotice(null);
    const form = new FormData(event.currentTarget);
    const email = String(form.get('email')).trim(), password = String(form.get('password'));
    try {
      const client = supabase();
      const { data, error } = signup ? await client.auth.signUp({ email, password }) :
        await client.auth.signInWithPassword({ email, password });
      if (error) throw error;
      if (signup && !data.session) setNotice({ kind: 'info', text: 'Tài khoản chưa đăng nhập. Nếu được yêu cầu xác minh email, chủ app cần tắt Confirm email theo hướng dẫn triển khai.' });
    } catch (error) { setNotice({ kind: 'error', text: authMessage(error) }); }
    finally { setAuthBusy(false); }
  }

  function addKey(event) {
    event.preventDefault();
    const key = keyInput.trim();
    if (!/^[A-Za-z0-9._-]{20,512}$/.test(key)) { setNotice({ kind: 'error', text: 'Key không hợp lệ. Dán nguyên API key từ Google AI Studio.' }); return; }
    if (keys.includes(key)) { setNotice({ kind: 'error', text: 'Key này đã có trong danh sách.' }); return; }
    if (keys.length >= 10) { setNotice({ kind: 'error', text: 'Tối đa 10 API key trong một tab.' }); return; }
    setNotice(null); updateKeys([...keys, key]); setKeyInput('');
  }

  const noticeBox = notice && <div className={`notice ${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.text}
    <button className="icon-button" onClick={() => setNotice(null)} aria-label="Ẩn thông báo"><Icon name="close" /></button></div>;

  return <><Head><title>OLPAI Chat · Luyện tập AI</title><meta name="description" content="Luyện tập Olympic AI với 2.000 token mỗi cuộc trò chuyện. Dùng API key của bạn, lưu lịch sử riêng." /><meta name="viewport" content="width=device-width, initial-scale=1" /></Head>
    {!authReady ? <main className="auth-page"><p>Đang mở không gian của bạn…</p></main> : !user ?
      <main className="auth-page"><div className="auth-layout"><section className="auth-intro"><span className="brand"><Icon name="chat" /> OLPAI Chat</span>
        <p className="eyebrow">KHÔNG GIAN LUYỆN TẬP AI</p><h1>Tập trung vào<br />ý tưởng của bạn.</h1>
        <p>Mỗi cuộc trò chuyện là một lần luyện tập.<br />2.000 token, context riêng và lịch sử được lưu theo tài khoản.</p>
        <div className="intro-chips"><span>Gemini Flash-Lite</span><span>Key của bạn</span><span>Chỉ nhập text</span></div>
      </section><section className="auth-card"><h2>{signup ? 'Tạo tài khoản' : 'Chào mừng trở lại'}</h2><p>{signup ? 'Email và mật khẩu, không cần tài khoản Google.' : 'Đăng nhập để tiếp tục cuộc trò chuyện của bạn.'}</p>
        {!configured ? <div className="notice info">Chưa cấu hình Supabase. Làm theo <code>DEPLOY_WEB.md</code> để bật đăng nhập và lưu lịch sử.</div> : noticeBox}
        <form onSubmit={authenticate}><label>Email<input name="email" type="email" autoComplete="email" placeholder="ban@example.com" required maxLength={254} disabled={!configured || authBusy} /></label>
          <label>Mật khẩu<input name="password" type="password" autoComplete={signup ? 'new-password' : 'current-password'} placeholder={signup ? 'Ít nhất 8 ký tự' : 'Nhập mật khẩu'} minLength={signup ? 8 : 1} maxLength={128} required disabled={!configured || authBusy} /></label>
          <button className="primary" disabled={!configured || authBusy}>{authBusy ? 'Đang xử lý…' : signup ? 'Đăng ký' : 'Đăng nhập'}</button>
        </form><p className="auth-switch">{signup ? 'Đã có tài khoản? ' : 'Chưa có tài khoản? '}<button className="text-button" disabled={authBusy} onClick={() => { setSignup(!signup); setNotice(null); }}>{signup ? 'Đăng nhập' : 'Đăng ký'}</button></p>
        <p className="small muted">Không gửi mail xác minh hoặc khôi phục mật khẩu. Hãy lưu mật khẩu của bạn.</p>
      </section></div></main> :
      <div className="shell"><aside className={`sidebar ${mobile ? 'mobile-open' : ''}`}><div className="sidebar-top"><span className="brand"><Icon name="chat" /> OLPAI Chat</span><button className="icon-button mobile-only" onClick={() => setMobile(false)} aria-label="Đóng thanh bên"><Icon name="close" /></button></div>
        <p className="sidebar-sub">Không gian luyện tập của bạn</p>
        <button className="new-chat" disabled={working || sending} onClick={() => task(async epoch => {
          const data = await api({ action: 'create' }); if (epoch !== generation.current) return;
          setSearch(''); await loadList(epoch); await openChat(data.id, epoch);
        })}><Icon name="plus" /> Cuộc trò chuyện mới</button>
        <label className="search"><Icon name="search" /><input aria-label="Tìm cuộc trò chuyện" value={search} onChange={event => setSearch(event.target.value)} placeholder="Tìm cuộc trò chuyện…" /></label>
        <p className="eyebrow history-label">{search ? 'KẾT QUẢ TÌM KIẾM' : 'CÁC CUỘC TRÒ CHUYỆN'}</p>
        <nav className="history" aria-label="Lịch sử cuộc trò chuyện">{sessions.filter(item => item.title.toLocaleLowerCase('vi').includes(search.toLocaleLowerCase('vi'))).map(item =>
          <button key={item.id} className={`history-item ${item.id === selected ? 'selected' : ''}`} title={item.title} aria-current={item.id === selected ? 'page' : undefined} disabled={sending || working} onClick={() => task(epoch => openChat(item.id, epoch))}>
            <span>{item.title}</span><small>{item.used_tokens.toLocaleString('vi-VN')} / 2.000{item.status === 'locked' ? ' · Đã khóa' : item.status === 'busy' ? ' · Đang xử lý' : ''}</small></button>)}
          {!sessions.length && <p className="muted small">Tạo cuộc trò chuyện đầu tiên để bắt đầu.</p>}
          {!!sessions.length && !sessions.some(item => item.title.toLocaleLowerCase('vi').includes(search.toLocaleLowerCase('vi'))) && <p className="muted small">Không tìm thấy cuộc trò chuyện.</p>}
        </nav><div className="sidebar-bottom"><button disabled={!sessions.length || working || sending} onClick={() => { setExportIds(selected ? [selected] : []); setModal('export'); }}><Icon name="download" /> Xuất JSON</button>
          <button disabled={working || sending} onClick={() => { setNotice(null); setModal('keys'); }}><Icon name="key" /> Quản lý API key <span className="count">{keys.length}</span></button>
          <div className="account"><div><strong>Tài khoản của bạn</strong><span title={user.email}>{user.email}</span></div><button className="icon-button" aria-label="Đăng xuất" disabled={sending || working} onClick={() => task(async () => {
            const { error } = await supabase().auth.signOut({ scope: 'local' }); if (error) throw new Error('Chưa đăng xuất được. Kiểm tra mạng rồi thử lại.');
          })}><Icon name="logout" /></button></div>
        </div>
      </aside>{mobile && <button className="sidebar-backdrop" aria-label="Đóng thanh bên" onClick={() => setMobile(false)} />}
      <main className="chat-main"><header className="topbar"><div className="topbar-title"><button className="icon-button mobile-only" onClick={() => setMobile(true)} aria-label="Mở thanh bên"><Icon name="menu" /></button><span>Luyện tập OLPAI</span><span className="model-tag">Flash-Lite</span></div>
        <div className="top-actions"><button className="icon-button" disabled={working || sending} aria-label="Làm mới" title="Làm mới trạng thái và lịch sử" onClick={() => task(async epoch => { await loadList(epoch); if (selected) await openChat(selected, epoch); })}><Icon name="refresh" /></button>
          <button className="icon-button" aria-label="Cài đặt" disabled={working || sending} onClick={() => { setNotice(null); setModal('keys'); }}>⋮</button></div>
        <div className="token-row"><span>Input + output <strong>{(state?.used_tokens || 0).toLocaleString('vi-VN')} / 2.000</strong></span><span>Còn <strong>{remaining.toLocaleString('vi-VN')}</strong> token</span></div>
        <progress value={state?.used_tokens || 0} max={TOKEN_LIMIT} aria-label="Token đã dùng" />
      </header><div className="conversation"><div className="messages-inner">{noticeBox}
        {!keys.length && <div className="notice info">Nhập API key của bạn trong <button className="text-button" onClick={() => setModal('keys')}>Quản lý API key</button> để gửi tin nhắn. Bạn vẫn có thể đọc và xuất lịch sử.</div>}
        {state?.status === 'locked' && <div className="notice error"><div><strong>Đã khóa gửi thêm</strong><p>{state.lock_reason}</p><p>{record.messages.length} tin nhắn đã lưu bên dưới. Bạn vẫn đọc và xuất JSON được.</p></div></div>}
        {state?.status === 'exhausted' && <div className="notice info">Đã hết 2.000 token. Tạo cuộc trò chuyện mới để luyện tiếp.</div>}
        {state?.status === 'busy' && <div className="notice info">Lượt gửi đang xử lý hoặc chưa xác nhận được kết quả. Bấm Làm mới để kiểm tra. Nếu tiến trình đã dừng, app sẽ đối chiếu sau 6 phút.</div>}
        {working && !record ? <p className="muted">Đang tải lịch sử…</p> : !record?.messages.length ? <div className="welcome"><span className="welcome-icon"><Icon name="chat" width="28" height="28" /></span><p className="eyebrow">SẴN SÀNG LUYỆN TẬP</p><h1>Hôm nay bạn muốn hỏi gì?</h1><p>Dán câu hỏi, code hoặc traceback để bắt đầu.</p><span className="muted small">2.000 token mỗi cuộc trò chuyện · Context riêng biệt</span></div> :
          record.messages.map(message => <article key={message.id} className={`message ${message.role}`}><div className="message-label">{message.role === 'user' ? 'Bạn' : 'OLPAI · Flash-Lite'}</div>
            {message.role === 'user' ? <pre className="user-text">{message.content}</pre> : <div className="markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{ pre: CopyBlock, img: () => <span>[Nội dung ảnh không được tải]</span>, a: ({ node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" /> }}>{message.content || (message.finish_reason === 'INPUT_EXHAUSTED' ? 'Input đã dùng hết ngân sách; không gọi AI.' : 'AI không trả văn bản.')}</ReactMarkdown>
              <p className="message-meta">Output {message.token_count} · Thinking {message.thinking_tokens} (không trừ hạn mức)</p>
              {['MAX_TOKENS', 'LOCAL_TOKEN_LIMIT'].includes(message.finish_reason) && <p className="cutoff">Đã chạm hạn mức. Câu trả lời/code có thể bị cắt; app không tự tiếp tục.</p>}</div>}</article>)}
        {sending && <p className="pending" role="status">Đang chờ Gemini… Giữ tab mở; không cần bấm gửi lại.</p>}
        <div ref={messagesEnd} />
      </div></div>
      <footer className="composer-area"><form className="composer" onSubmit={send}><textarea aria-label="Tin nhắn" placeholder={keys.length ? 'Nhập tin nhắn…' : 'Nhập API key để bắt đầu…'} value={draft} maxLength={100000} rows={2}
        disabled={sending || working || !selected || state?.status !== 'active'} onChange={event => setDrafts(current => ({ ...current, [selected]: event.target.value }))}
        onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.form.requestSubmit(); } }} />
        <button className="send-button" type="submit" aria-label="Gửi tin nhắn" disabled={sending || working || !keys.length || !draft.trim() || state?.status !== 'active'}><Icon name="send" /></button></form>
        <div className="composer-note"><span>Enter để gửi · Shift + Enter để xuống dòng</span><button className="text-button" disabled={!record} onClick={() => setModal('details')}>Chi tiết cuộc trò chuyện</button></div>
      </footer></main></div>}
    {user && modal && <Modal title={modal === 'keys' ? 'API key Gemini' : modal === 'export' ? 'Xuất cuộc trò chuyện' : 'Chi tiết cuộc trò chuyện'} close={() => { setModal(null); setKeyInput(''); setNotice(null); }}>
      {noticeBox}
      {modal === 'keys' ? <><p>Tab này giữ key khi tải lại trang. Đăng xuất để xóa key. Key được gửi qua máy chủ khi gọi Gemini.</p>
        <div className="key-list">{keys.map((_key, index) => <div className="key-row" key={index}><div><strong>Key {index + 1}</strong><span>{(rotation.current.cooldowns[index] || 0) > Date.now() ? `Chờ khoảng ${Math.ceil((rotation.current.cooldowns[index] - Date.now()) / 1000)} giây · đóng/mở để cập nhật` : 'Sẵn sàng'}</span></div><button disabled={sending} onClick={() => {
          updateKeys(keys.filter((_, position) => position !== index)); rotation.current = { next: 0, cooldowns: {} }; setKeyMeta(null);
        }}>Xóa</button></div>)}</div>
        <form onSubmit={addKey}><label>Thêm API key<input type="password" autoComplete="off" value={keyInput} onChange={event => setKeyInput(event.target.value)} placeholder="Dán key từ Google AI Studio" maxLength={512} required disabled={sending} /></label><button className="primary" disabled={sending || keys.length >= 10}>Thêm API key</button></form>
        <p className="small muted">Luân phiên sau mỗi câu trả lời; tự chuyển key khi gặp quota HTTP 429. Các key cùng Google project dùng chung quota.</p>
        <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener noreferrer">Lấy key tại Google AI Studio</a></> :
      modal === 'export' ? <><p>Chọn các cuộc trò chuyện để tải chung trong một file JSON.</p><div className="export-list">{sessions.map(item => <label className="check-row" key={item.id}><input type="checkbox" checked={exportIds.includes(item.id)} onChange={event => setExportIds(current => event.target.checked ? [...current, item.id] : current.filter(id => id !== item.id))} />{item.title}</label>)}</div>
        <button className="primary" disabled={!exportIds.length || working} onClick={() => task(async () => {
          const data = await api({ action: 'export', ids: exportIds.slice(0, 200) });
          for (let i = 200; i < exportIds.length; i += 200) {
            const batch = await api({ action: 'export', ids: exportIds.slice(i, i + 200) });
            data.conversations.push(...batch.conversations);
          }
          const objectUrl = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' }));
          const link = document.createElement('a'); link.href = objectUrl; link.download = 'olpai-conversations.json'; link.click(); setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
        })}>{working ? 'Đang xuất…' : `Tải JSON (${exportIds.length})`}</button><p className="small muted">Không chứa API key. Không tốn token.</p></> :
      <><p>Model: <code>{state?.model || MODEL}</code></p><p>Model phản hồi: {state?.actual_model || 'Chưa có phản hồi'}</p><p>Input: {state?.input_tokens || 0} · Output: {state?.output_tokens || 0}</p><p>Thinking: {state?.thinking_tokens || 0} · Mức MINIMAL · Không trừ ngân sách</p><p>System prompt: {state?.prompt_version}</p><p>{keyMeta || 'Chưa dùng key trong tab này'}</p><p className="small muted">Hạn mức được kiểm tra trên máy chủ và database. Lịch sử thuộc tài khoản đang đăng nhập.</p>
        <button className="danger" disabled={working || sending || state?.status === 'busy'} onClick={() => {
          if (confirm('Xóa vĩnh viễn cuộc trò chuyện này? Hãy xuất JSON trước nếu cần giữ lại.')) task(async epoch => {
            await api({ action: 'delete', sessionId: selected }); if (epoch !== generation.current) return;
            setModal(null); setRecord(null); setSelected(null); currentId.current = null;
            setDrafts(current => { const next = { ...current }; delete next[selected]; return next; });
            const list = await loadList(epoch); if (list.length) await openChat(list[0].id, epoch);
          });
        }}>Xóa cuộc trò chuyện này</button></>}
    </Modal>}
  </>;
}
