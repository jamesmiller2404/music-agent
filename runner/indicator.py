"""Windows Task Manager title + clickable System Tray live monitor for Music Agent Runner."""

import collections
import ctypes
import datetime
import os
import sys
import threading
import time
import webbrowser
from typing import Any, Callable, Optional


def _set_windows_console_title(title: str) -> None:
    """Updates the window title in native Windows Console, Git Bash (mintty), Windows Terminal, and Task Manager."""
    if os.name == "nt":
        try:
            ctypes.windll.kernel32.SetConsoleTitleW(title)
        except Exception:
            pass
    try:
        sys.stdout.write(f"\033]0;{title}\007")
        sys.stdout.flush()
    except Exception:
        pass


class ActivityIndicator:
    """Tracks live remote user telemetry and displays it in Task Manager, System Tray, and a clickable Monitor UI."""

    def __init__(
        self,
        monitor_url: Optional[str] = None,
        on_quit: Optional[Callable[[], None]] = None,
    ):
        self._lock = threading.Lock()
        self._started_at = time.time()
        self._paused = False
        self._active_user: Optional[str] = None
        self._active_action: Optional[str] = None
        self._active_label: Optional[str] = None
        self._progress_text: str = ""
        self._active_telemetry: dict[str, str] = {}
        self._active_since: Optional[float] = None
        self._queue_depth: int = 0
        self._history: collections.deque[dict[str, Any]] = collections.deque(maxlen=100)

        self._monitor_url = monitor_url
        self._on_quit = on_quit
        self._tray_icon = None
        self._tray_thread: Optional[threading.Thread] = None
        self._icons = {}

        self._refresh_ui()

    @property
    def paused(self) -> bool:
        with self._lock:
            return self._paused

    def toggle_paused(self) -> bool:
        with self._lock:
            self._paused = not self._paused
            paused_now = self._paused
        self._refresh_ui()
        return paused_now

    def open_monitor(self) -> None:
        if self._monitor_url:
            try:
                webbrowser.open(self._monitor_url)
            except Exception:
                pass

    def record_event(
        self,
        user_email: str,
        action: str,
        query: str,
        telemetry: Optional[dict[str, Any]] = None,
        details: str = "",
    ) -> None:
        tel = telemetry or {}
        entry = {
            "ts": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "user_email": user_email or "unknown",
            "action": action,
            "query": query,
            "ip": tel.get("ip") or "Unknown",
            "location": tel.get("location") or "Unknown",
            "isp": tel.get("isp") or "",
            "timezone": tel.get("timezone") or "",
            "colo": tel.get("colo") or "",
            "user_agent": tel.get("user_agent") or "",
            "details": details,
        }
        with self._lock:
            self._history.appendleft(entry)

    def clear_history(self) -> None:
        with self._lock:
            self._history.clear()

    def get_snapshot(self) -> dict[str, Any]:
        with self._lock:
            return {
                "uptime_sec": int(time.time() - self._started_at),
                "paused": self._paused,
                "active_user": self._active_user,
                "active_action": self._active_action,
                "active_label": self._active_label,
                "progress_text": self._progress_text,
                "active_telemetry": dict(self._active_telemetry),
                "active_duration_sec": int(time.time() - self._active_since) if self._active_since else 0,
                "queue_depth": self._queue_depth,
                "recent_events": list(self._history),
            }

    def set_activity(
        self,
        user_email: Optional[str],
        label: Optional[str],
        progress_text: str = "",
        queue_depth: Optional[int] = None,
        notify: bool = False,
        action: str = "Working",
        telemetry: Optional[dict[str, Any]] = None,
    ) -> None:
        with self._lock:
            if self._active_user != user_email or self._active_label != label:
                self._active_since = time.time()
            self._active_user = user_email
            self._active_action = action
            self._active_label = label
            self._progress_text = progress_text
            if telemetry is not None:
                self._active_telemetry = dict(telemetry)
            if queue_depth is not None:
                self._queue_depth = queue_depth
        self._refresh_ui()

        if notify and user_email and label and self._tray_icon is not None:
            loc = (telemetry or {}).get("location") or ""
            loc_str = f" ({loc})" if loc else ""
            try:
                self._tray_icon.notify(f"{user_email}{loc_str}: {label}", "Music Agent Active")
            except Exception:
                pass

    def set_queue_depth(self, queue_depth: int) -> None:
        with self._lock:
            self._queue_depth = queue_depth
        self._refresh_ui()

    def clear_activity(self, queue_depth: int = 0) -> None:
        with self._lock:
            self._active_user = None
            self._active_action = None
            self._active_label = None
            self._progress_text = ""
            self._active_telemetry = {}
            self._active_since = None
            self._queue_depth = queue_depth
        self._refresh_ui()

    def _build_status_strings(self) -> tuple[str, str, str]:
        with self._lock:
            paused = self._paused
            user = self._active_user
            label = self._active_label
            prog = self._progress_text
            qdepth = self._queue_depth
            loc = self._active_telemetry.get("location") or ""

        if user:
            short_user = user.split("@")[0] if "@" in user else user
            prog_part = f" ({prog})" if prog else ""
            loc_part = f" [{loc}]" if loc else ""
            queue_part = f" [+{qdepth} queued]" if qdepth > 0 else ""
            state = "active"
            console_title = f"Music Agent Runner [ACTIVE: {user}{loc_part} — {label or 'Working'}{prog_part}]{queue_part}"
            tooltip = f"Music Agent ACTIVE (click for details)\n{short_user}{loc_part}\n{label or 'Working'}{prog_part}"
        elif paused:
            state = "paused"
            console_title = "Music Agent Runner [PAUSED]"
            tooltip = "Music Agent — PAUSED (click for status dashboard)"
        else:
            state = "idle"
            console_title = "Music Agent Runner [IDLE]"
            tooltip = "Music Agent — Online / Idle (click for live status dashboard)"
        return state, console_title, tooltip[:120]

    def _refresh_ui(self) -> None:
        state, console_title, tooltip = self._build_status_strings()
        _set_windows_console_title(console_title)

        icon = self._tray_icon
        if icon is not None:
            try:
                if state in self._icons:
                    icon.icon = self._icons[state]
                icon.title = tooltip
                icon.update_menu()
            except Exception:
                pass

    def start_tray(self) -> bool:
        """Starts the Windows System Tray indicator; left-clicking opens the Live Status Dashboard."""
        try:
            import pystray
            from PIL import Image, ImageDraw
        except ImportError:
            print("ℹ️  System tray optional packages (pystray/pillow) not installed; Task Manager title indicator is active.")
            return False

        def make_dot_icon(fill_rgb: tuple[int, int, int], ring_rgb: tuple[int, int, int]):
            img = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
            draw = ImageDraw.Draw(img)
            draw.ellipse((4, 4, 60, 60), fill=ring_rgb)
            draw.ellipse((12, 12, 52, 52), fill=fill_rgb)
            draw.ellipse((26, 26, 38, 38), fill=(255, 255, 255, 230))
            return img

        self._icons = {
            "idle": make_dot_icon((34, 197, 94, 255), (21, 128, 61, 255)),      # Green
            "active": make_dot_icon((245, 158, 11, 255), (220, 38, 38, 255)),   # Amber / Red ring
            "paused": make_dot_icon((148, 163, 184, 255), (71, 85, 105, 255)),  # Slate gray
        }

        def status_text(_item):
            _, _, tip = self._build_status_strings()
            return tip.replace("\n", " | ")

        def pause_label(_item):
            return "Resume Remote Downloads" if self.paused else "Pause Remote Downloads"

        def on_open_dashboard(_icon, _item):
            self.open_monitor()

        def on_toggle_pause(_icon, _item):
            now_paused = self.toggle_paused()
            print(f"⏸️  Remote downloads {'PAUSED' if now_paused else 'RESUMED'} via System Tray.")

        def on_quit_clicked(icon, _item):
            icon.stop()
            if self._on_quit:
                self._on_quit()

        # default=True makes left-clicking (or double-clicking) the tray icon immediately open the Live Status Dashboard!
        menu = pystray.Menu(
            pystray.MenuItem("Open Live Status Dashboard", on_open_dashboard, default=True),
            pystray.MenuItem(status_text, None, enabled=False),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem(pause_label, on_toggle_pause),
            pystray.MenuItem("Quit Music Agent Runner", on_quit_clicked),
        )

        self._tray_icon = pystray.Icon("music_agent_runner", self._icons["idle"], "Music Agent — Online (Idle)", menu)
        self._tray_thread = threading.Thread(target=self._tray_icon.run, daemon=True)
        self._tray_thread.start()
        self._refresh_ui()
        print("🟢 Windows System Tray + Task Manager activity indicator started.")
        print("   Tip: Click the green Music Agent dot (check '^' near the clock to pin it) to open the Live Status Dashboard.")
        return True

    def stop_tray(self) -> None:
        if self._tray_icon is not None:
            try:
                self._tray_icon.stop()
            except Exception:
                pass
