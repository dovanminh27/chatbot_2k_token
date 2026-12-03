import os
from pathlib import Path
import re
import secrets

import streamlit as st

from olpai.config import load_api_key, load_public_mode
from olpai.exporting import export_conversations
from olpai.key_pool import KeyPool
from olpai.models import ChatError, DEFAULT_MODEL, TOKEN_LIMIT
from olpai.runtime import Runtime
from olpai.service import ChatService
from olpai.storage import Store

st.set_page_config(page_title="OLPAI · 2.000 token", page_icon=":material/chat:", layout="wide")

@st.cache_resource(on_release=lambda value: value.lock.close())
def get_runtime(data_dir: str) -> Runtime:
    return Runtime(Path(data_dir))


@st.cache_resource(scope="session", max_entries=1, on_release=lambda value: value.close())
def get_gateway(api_keys: tuple[str, ...]) -> KeyPool:
    return KeyPool(api_keys)


project_dir = Path(__file__).resolve().parent
st.session_state.setdefault("visitor_api_key", "")
st.session_state.setdefault("visitor_api_keys", [st.session_state.visitor_api_key]
                            if st.session_state.visitor_api_key else [])
st.session_state.setdefault("api_key_mode", "replace")
st.session_state.setdefault("suppress_local_key", False)
st.session_state.setdefault("restore_drafts", {})
st.session_state.setdefault("api_key_dialog_open", False)
st.session_state.setdefault("export_dialog_open", False)
try:
    public_mode = load_public_mode(project_dir)
    local_key = "" if public_mode or st.session_state.suppress_local_key else load_api_key(project_dir)
except ChatError as exc:
    st.error(str(exc))
    st.stop()
api_keys = tuple(st.session_state.visitor_api_keys) or ((local_key,) if local_key else ())
api_key = api_keys[0] if api_keys else ""


def set_api_keys(keys):
    get_gateway.clear()
    st.session_state.visitor_api_keys = list(dict.fromkeys(keys))
    st.session_state.visitor_api_key = keys[0] if keys else ""
    st.session_state.suppress_local_key = True


def remove_api_key(index):
    set_api_keys([key for i, key in enumerate(api_keys) if i != index])


def dismiss_api_key_dialog():
    st.session_state.api_key_dialog_open = False


@st.dialog("API key Gemini", icon=":material/key:", on_dismiss=dismiss_api_key_dialog)
def api_key_dialog():
    st.caption("Các key chỉ dùng trong phiên trình duyệt này. Tải lại trang cần nhập lại key.")
    st.caption("Key được gửi tới máy chủ ứng dụng để gọi Gemini; không ghi vào file hoặc lịch sử chat.")
    if api_keys:
        pool = get_gateway(api_keys)
        st.caption(f"Đã có {len(api_keys)} key · Luân phiên sau mỗi câu trả lời; tự chuyển khi gặp HTTP 429.")
        for number, wait in pool.statuses():
            with st.container(horizontal=True, vertical_alignment="center"):
                st.markdown(f"**Key {number}** · " + (f"Chờ {wait} giây" if wait else "Sẵn sàng"))
                st.button("Xóa", key=f"remove_api_key_{number}",
                          on_click=remove_api_key, args=(number - 1,))
    st.caption("Quota tính theo project; các key cùng project dùng chung hạn mức.")
    st.link_button("Lấy key từ Google AI Studio", "https://aistudio.google.com/apikey")
    adding = st.session_state.api_key_mode == "add"
    with st.form("api_key_form", clear_on_submit=True):
        entered_key = st.text_input("API key của bạn", type="password", key="api_key_entry", autocomplete="off")
        submitted = st.form_submit_button("Thêm API key" if adding else "Dùng API key", type="primary", width="stretch")
        if not adding and api_keys:
            st.caption("Dùng API key sẽ thay toàn bộ danh sách hiện tại bằng key mới.")
    if submitted:
        if not entered_key or not entered_key.strip():
            st.error("Hãy nhập API key trước khi tiếp tục.")
        elif adding and entered_key.strip() in api_keys:
            st.error("Key này đã có trong danh sách.")
        else:
            set_api_keys([*api_keys, entered_key.strip()] if adding else [entered_key.strip()])
            st.session_state.api_key_dialog_open = False
            st.session_state["key_notice"] = (
                f"Đã thêm key. Có {len(st.session_state.visitor_api_keys)} key dùng round robin."
                if adding else "Đã nhập API key cho phiên này."
            )
            st.rerun()


st.html("""
<style>
#MainMenu { display: none; }
[data-testid="stAppDeployButton"] { display: none; }
[data-testid="stToolbarActions"] { margin-right: 3rem; }
.st-key-api_menu {
    position: fixed;
    top: 0.6rem;
    right: 0.65rem;
    width: auto !important;
    z-index: 1000000;
}
.st-key-api_menu button { min-width: 2rem; padding: 0.3rem 0.45rem; }
.st-key-api_menu button [aria-hidden="true"] { display: none; }
.st-key-api_menu button p { font-size: 1.6rem; line-height: 1; }
</style>
""")
key_actions = ["Nhập / đổi API key", "Thêm API key"]
if api_key:
    key_actions.append("Xóa API key khỏi phiên")
key_action = st.menu_button("⋮", key_actions, key="api_menu", help="Cài đặt API key", type="tertiary")
if key_action in {"Nhập / đổi API key", "Thêm API key"}:
    st.session_state.api_key_mode = "add" if key_action == "Thêm API key" else "replace"
    st.session_state.api_key_dialog_open = True
    st.session_state.export_dialog_open = False
elif key_action == "Xóa API key khỏi phiên":
    set_api_keys([])
    st.session_state["key_notice"] = "Đã xóa toàn bộ API key khỏi phiên này."
    st.rerun()
if st.session_state.api_key_dialog_open:
    api_key_dialog()

data_dir = os.environ.get("OLPAI_DATA_DIR", str(Path(__file__).resolve().parent / "data"))
if public_mode:
    workspace_id = st.query_params.get("workspace", "")
    if not re.fullmatch(r"[0-9a-f]{64}", workspace_id):
        workspace_id = secrets.token_hex(32)
        st.query_params["workspace"] = workspace_id
    data_dir = str(Path(data_dir) / "public")
try:
    runtime = get_runtime(data_dir)
except RuntimeError as exc:
    st.error(str(exc))
    st.stop()
store = runtime.workspace_store(workspace_id) if public_mode else runtime.store
if getattr(store, "BUDGET_VERSION", 1) != Store.BUDGET_VERSION:
    runtime.store = store = Store(store.path)
model = os.environ.get("GEMINI_MODEL", DEFAULT_MODEL)


def new_chat():
    st.session_state["session"] = store.create_session(model)
    st.query_params["session"] = st.session_state["session"]
    st.session_state["chat_search"] = ""


def select_chat():
    chosen = st.session_state.get("chat_picker")
    if chosen:
        st.session_state["session"] = chosen
        st.query_params["session"] = chosen


def open_export_dialog():
    st.session_state.export_dialog_open = True
    st.session_state.api_key_dialog_open = False


def dismiss_export_dialog():
    st.session_state.export_dialog_open = False


@st.dialog("Xuất cuộc trò chuyện", width="medium", icon=":material/download:", on_dismiss=dismiss_export_dialog)
def export_dialog():
    st.caption("Chọn một hoặc nhiều cuộc trò chuyện để tải chung trong một file JSON.")
    selected_ids = st.multiselect(
        "Cuộc trò chuyện muốn xuất", list(session_by_id),
        default=[selected], key="export_session_ids",
        format_func=lambda sid: session_by_id[sid]["title"],
    )
    if selected_ids:
        try:
            data = export_conversations(store, selected_ids)
        except ChatError as exc:
            st.error(str(exc))
            return
        st.caption(f"Đã chọn {len(selected_ids)} cuộc trò chuyện. File không chứa API key.")
    else:
        data = b""
        st.info("Chọn ít nhất một cuộc trò chuyện để xuất.")
    st.download_button(
        "Tải JSON", data=data, file_name="olpai-conversations.json", mime="application/json",
        key="download_chat_json", icon=":material/download:", type="primary", width="stretch",
        disabled=not selected_ids, on_click="ignore",
    )


sessions = store.list_sessions()
if not sessions:
    new_chat()
    sessions = store.list_sessions()
session_by_id = {session["id"]: session for session in sessions}
if "session" not in st.session_state:
    st.session_state["session"] = st.query_params.get("session")
if st.session_state.get("session") not in session_by_id:
    st.session_state["session"] = sessions[0]["id"]
selected = st.session_state["session"]
st.query_params["session"] = selected

with st.sidebar:
    st.subheader("OLPAI Chatbot", anchor=False)
    st.caption("Không gian luyện tập của bạn")
    st.button("Cuộc trò chuyện mới", icon=":material/add:", on_click=new_chat,
              key="new_chat", width="stretch")
    search = st.text_input(
        "Tìm cuộc trò chuyện", placeholder="Tìm cuộc trò chuyện…", type="search",
        key="chat_search", label_visibility="collapsed", live="300ms",
    )
    visible_ids = [sid for sid in session_by_id
                   if search.strip().casefold() in session_by_id[sid]["title"].casefold()]
    st.caption("KẾT QUẢ TÌM KIẾM" if search.strip() else "CÁC CUỘC TRÒ CHUYỆN")
    # Keep the open conversation independent of the search results. Filtering
    # must never switch context, clear a draft, or alter the exported selection.
    st.session_state["chat_picker"] = selected if selected in visible_ids else None
    if visible_ids:
        st.radio(
            "Các cuộc trò chuyện", visible_ids, index=None,
            format_func=lambda sid: session_by_id[sid]["title"],
            key="chat_picker", on_change=select_chat, width="stretch",
            label_visibility="collapsed",
        )
    else:
        st.caption("Không tìm thấy cuộc trò chuyện phù hợp.")
    st.space("small")
    st.button("Xuất JSON", icon=":material/download:", on_click=open_export_dialog,
              key="open_export", width="stretch")
    st.caption("Lịch sử được lưu riêng cho lượt truy cập này." if public_mode else "Lịch sử được lưu tự động trên máy này.")
    st.button("Làm mới trạng thái", icon=":material/refresh:", width="stretch")

if not selected or selected not in session_by_id:
    st.info("Chọn một session hoặc bấm Cuộc trò chuyện mới.")
    st.stop()
session = store.get_session(selected)
remaining = TOKEN_LIMIT - session["used_tokens"]
if st.session_state.export_dialog_open:
    export_dialog()
token_background = st.get_option("theme.backgroundColor") or (
    "#0e1117" if st.context.theme.type == "dark" else "#ffffff"
)
st.html(f"""
<style>
.stMainBlockContainer {{
    max-width: 1120px;
    padding-top: 1.5rem;
    padding-bottom: 2rem;
}}
[data-testid="stSidebarContent"] {{
    padding-top: 0.5rem;
}}
.st-key-new_chat button {{ min-height: 3rem; justify-content: flex-start; }}
.st-key-chat_picker [data-testid="stRadioGroup"] {{
    gap: 0.375rem;
}}
.st-key-chat_picker [data-testid="stRadioGroup"] > div {{
    width: 100%;
}}
.st-key-chat_picker [data-testid="stRadioOption"] {{
    display: block;
    width: 100%;
    min-height: 2.8rem;
    margin: 0;
    padding: 0.65rem 0.875rem;
    border: 1px solid color-mix(in srgb, currentColor 20%, transparent);
    border-radius: 0.625rem;
    background: color-mix(in srgb, currentColor 3%, transparent);
    cursor: pointer;
    transition: background 120ms ease, border-color 120ms ease;
}}
.st-key-chat_picker [data-testid="stRadioOption"] > div > div:first-child {{
    display: none;
}}
.st-key-chat_picker [data-testid="stRadioOption"] p {{
    margin: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}}
.st-key-chat_picker [data-testid="stRadioOption"]:hover {{
    background: color-mix(in srgb, currentColor 7%, transparent);
    border-color: color-mix(in srgb, currentColor 35%, transparent);
}}
.st-key-chat_picker [data-testid="stRadioOption"][data-selected="true"] {{
    border-color: currentColor;
    background: color-mix(in srgb, currentColor 6%, transparent);
}}
.st-key-chat_picker [data-testid="stRadioOption"][data-selected="true"] p {{
    font-weight: 600;
}}
.st-key-chat_picker [data-testid="stRadioOption"][data-focus-visible="true"] {{
    outline: 2px solid currentColor;
    outline-offset: 2px;
}}
[data-testid="stLayoutWrapper"]:has(> .st-key-token_bar) {{
    position: sticky;
    top: 3.75rem;
    z-index: 100;
    background: {token_background};
    padding: 0.75rem 0;
    border-bottom: 1px solid rgba(128, 128, 128, 0.25);
}}
[data-testid="stChatInput"] {{
    border-radius: 1.75rem;
    padding: 0.65rem 0.875rem;
    box-shadow: 0 3px 18px rgba(0, 0, 0, 0.04);
}}
.st-key-welcome {{ min-height: clamp(260px, 48vh, 580px); justify-content: center; }}
@media (max-width: 640px) {{
    .stMainBlockContainer {{ padding-top: 1rem; padding-left: 1rem; padding-right: 1rem; }}
    .st-key-welcome {{ min-height: 32vh; }}
}}
</style>
""")
with st.container(key="token_bar", gap="small"):
    with st.container(horizontal=True, horizontal_alignment="distribute", vertical_alignment="center"):
        st.markdown("**Luyện tập OLPAI**")
        with st.popover("Chi tiết", icon=":material/tune:"):
            if api_keys:
                pool = get_gateway(api_keys)
                st.caption(f"Round robin: {len(api_keys)} key · Key trả lời gần nhất: {pool.last_key or 'chưa có'}")
            st.caption(
                f"Input: {session['input_tokens']} · Output: {session['output_tokens']} · "
                f"Thinking: {session['thinking_tokens']} (không trừ hạn mức)"
            )
            st.caption(f"Model yêu cầu: {session['model']}")
            st.caption(f"Model phản hồi: {session['actual_model'] or 'chưa có phản hồi'}")
    st.progress(session["used_tokens"] / TOKEN_LIMIT,
                text=f"Input + output: {session['used_tokens']} / 2.000 token — Còn {remaining}")

notice = st.session_state.pop("notice", None)
if notice and session["status"] != "locked":
    st.error(notice)
key_notice = st.session_state.pop("key_notice", None)
if key_notice:
    st.success(key_notice)
if not api_key:
    st.info("Mở menu ⋮ ở góc trên bên phải → Nhập / đổi API key để bắt đầu.")

messages = store.messages(selected)
if session["status"] == "locked":
    st.error(session["lock_reason"] or "Không xác định được token đã tiêu. Session đã bị khóa.")
    st.info(
        f"Chỉ khóa gửi thêm; {len(messages)} tin nhắn đã lưu vẫn ở bên dưới. "
        "Bạn có thể đọc, sao chép hoặc bấm Xuất JSON để tải toàn bộ cuộc trò chuyện."
    )
    st.caption("Số token còn lại chỉ dựa trên usage đã xác nhận; lượt lỗi có thể đã tiêu thêm token.")
if not messages:
    with st.container(key="welcome", horizontal_alignment="center", gap="small"):
        st.caption("SẴN SÀNG LUYỆN TẬP", text_alignment="center")
        st.title("Hôm nay bạn muốn hỏi gì?", anchor=False, text_alignment="center")
        st.caption("Dán câu hỏi, code hoặc traceback để bắt đầu.", text_alignment="center")
        st.caption("2.000 token mỗi cuộc trò chuyện · Context riêng biệt", text_alignment="center")
for message in messages:
    with st.chat_message(message["role"]):
        if message["content"]:
            if message["role"] == "user":
                st.text(message["content"])
            else:
                st.markdown(message["content"])
        elif message["finish_reason"] == "INPUT_EXHAUSTED":
            st.caption("Tin nhắn đã dùng hết ngân sách; không gọi AI.")
        else:
            st.caption("AI không trả văn bản. Thinking chỉ được thống kê, không trừ hạn mức.")
        if message["role"] == "assistant":
            st.caption(
                f"Output: {message['token_count']} · Thinking: {message['thinking_tokens']} · "
                f"Kết thúc: {message['finish_reason']}"
            )
            if message["finish_reason"] in {"MAX_TOKENS", "LOCAL_TOKEN_LIMIT"}:
                st.warning("AI đã chạm giới hạn đầu ra. Câu trả lời có thể bị cắt giữa câu hoặc code.")

if session["status"] == "exhausted":
    st.warning("Session đã hết 2.000 token. Bấm Cuộc trò chuyện mới để tiếp tục với context trống.")
elif session["status"] == "busy":
    st.info("Session đang xử lý một lượt gửi. Bấm Làm mới trạng thái sau khi lượt đó hoàn tất.")

chat_key = f"chat_{selected}"
draft = st.session_state.restore_drafts.pop(selected, None)
if draft is not None and session["status"] == "active":
    st.session_state[chat_key] = draft
text = st.chat_input(
    "Nhập tin nhắn… (Shift + Enter để xuống dòng)", key=chat_key, accept_file=False,
    accept_audio=False, submit_mode="disable",
    disabled=session["status"] != "active" or not api_key,
)
if text is not None:
    try:
        with st.spinner("Đang đếm token và chờ AI… Gemini có thể cần đến 5 phút để phản hồi."):
            ChatService(store, get_gateway(api_keys)).send_turn(selected, text)
    except ChatError as exc:
        st.session_state.restore_drafts[selected] = text
        st.session_state["notice"] = str(exc)
    st.rerun()
