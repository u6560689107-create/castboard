package it.castboard.app

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.Intent
import android.graphics.Path
import android.graphics.PointF
import android.os.Handler
import android.os.Looper
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONObject
import kotlin.math.abs
import kotlin.math.min

/**
 * Esegue sul telefono i tocchi fatti sulla LIM.
 * tocco → tocco · pressione lunga → pressione lunga · trascinamento → swipe/trascinamento
 * due dita sulla LIM → scorrimento · tasto destro (penna/mouse) → Indietro
 */
class TouchService : AccessibilityService() {

    companion object {
        @Volatile var instance: TouchService? = null
    }

    private val main = Handler(Looper.getMainLooper())
    private val pts = ArrayList<PointF>()
    private var downAt = 0L
    private var btn = 0
    private var pendDx = 0
    private var pendDy = 0
    private val flushScroll = Runnable { doScroll() }

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
    }

    override fun onUnbind(intent: Intent?): Boolean {
        instance = null
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        instance = null
        super.onDestroy()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {}
    override fun onInterrupt() {}

    fun handle(ev: JSONObject) {
        when (ev.optString("t")) {
            "down" -> {
                pts.clear(); pts.add(point(ev))
                downAt = SystemClock.uptimeMillis()
                btn = ev.optInt("b", 0)
            }
            "move" -> if (downAt != 0L) {
                val p = point(ev); val l = pts.last()
                if (abs(p.x - l.x) + abs(p.y - l.y) >= 2f && pts.size < 2000) pts.add(p)
            }
            "up" -> {
                if (downAt == 0L) return
                val dur = (SystemClock.uptimeMillis() - downAt).coerceIn(40L, 50_000L)
                downAt = 0L
                if (btn == 2) { performGlobalAction(GLOBAL_ACTION_BACK); return }
                gesture(pts.toList(), dur)
            }
            "text" -> typeText(ev.optString("s"))
            "key" -> key(ev.optString("k"), ev.optString("mod"))
            "scroll" -> {
                pendDx += ev.optInt("dx", 0); pendDy += ev.optInt("dy", 0)
                main.removeCallbacks(flushScroll)
                main.postDelayed(flushScroll, 70)
            }
        }
    }

    // ---------------------------------------------------------------- tastiera virtuale
    /** Campo di testo in cui si sta scrivendo sul telefono (quello con il cursore). */
    private fun field(): AccessibilityNodeInfo? =
        rootInActiveWindow?.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)?.takeIf { it.isEditable }

    private fun current(n: AccessibilityNodeInfo): String =
        if (n.isShowingHintText) "" else (n.text?.toString() ?: "")

    private fun selection(n: AccessibilityNodeInfo, len: Int): Pair<Int, Int> {
        var a = n.textSelectionStart; var b = n.textSelectionEnd
        if (a < 0 || b < 0) { a = len; b = len }
        return minOf(a, b).coerceIn(0, len) to maxOf(a, b).coerceIn(0, len)
    }

    private fun setText(n: AccessibilityNodeInfo, text: String, cursor: Int) {
        n.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
        })
        moveCursor(n, cursor)
    }

    private fun moveCursor(n: AccessibilityNodeInfo, pos: Int) {
        n.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, Bundle().apply {
            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, pos)
            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, pos)
        })
    }

    private fun typeText(s: String) {
        if (s.isEmpty()) return
        val n = field() ?: return
        val cur = current(n)
        val (a, b) = selection(n, cur.length)
        setText(n, cur.substring(0, a) + s + cur.substring(b), a + s.length)
    }

    private fun key(k: String, mod: String) {
        if (k == "Escape") { performGlobalAction(GLOBAL_ACTION_BACK); return }
        val n = field() ?: return
        val cur = current(n)
        val (a, b) = selection(n, cur.length)
        when {
            mod == "cmd" && k == "a" -> n.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, Bundle().apply {
                putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, 0)
                putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, cur.length)
            })
            mod == "cmd" && k == "c" -> n.performAction(AccessibilityNodeInfo.ACTION_COPY)
            mod == "cmd" && k == "v" -> n.performAction(AccessibilityNodeInfo.ACTION_PASTE)
            mod == "cmd" && k == "x" -> n.performAction(AccessibilityNodeInfo.ACTION_CUT)
            k == "Backspace" -> when {
                a != b -> setText(n, cur.substring(0, a) + cur.substring(b), a)
                a > 0 -> setText(n, cur.substring(0, a - 1) + cur.substring(a), a - 1)
            }
            k == "Delete" -> when {
                a != b -> setText(n, cur.substring(0, a) + cur.substring(b), a)
                a < cur.length -> setText(n, cur.substring(0, a) + cur.substring(a + 1), a)
            }
            k == "ArrowLeft" -> moveCursor(n, (a - 1).coerceAtLeast(0))
            k == "ArrowRight" -> moveCursor(n, (b + 1).coerceAtMost(cur.length))
            k == "Home" || k == "ArrowUp" -> moveCursor(n, 0)
            k == "End" || k == "ArrowDown" -> moveCursor(n, cur.length)
            k == "Tab" -> typeText("\t")
            k == "Enter" -> {
                if (Build.VERSION.SDK_INT >= 30) {
                    n.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id)
                } else if (n.isMultiLine) typeText("\n")
            }
        }
    }

    private fun point(ev: JSONObject): PointF {
        val (w, h) = realScreenSize()
        val x = (ev.optDouble("x", 0.0) * (w - 1)).toFloat().coerceIn(0f, (w - 1).toFloat())
        val y = (ev.optDouble("y", 0.0) * (h - 1)).toFloat().coerceIn(0f, (h - 1).toFloat())
        return PointF(x, y)
    }

    private fun gesture(list: List<PointF>, durationMs: Long) {
        if (list.isEmpty()) return
        val path = Path()
        path.moveTo(list[0].x, list[0].y)
        for (i in 1 until list.size) path.lineTo(list[i].x, list[i].y)
        val dur = min(durationMs, GestureDescription.getMaxGestureDuration() - 1)
        val g = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0, dur))
            .build()
        dispatchGesture(g, null, null)
    }

    /** dy > 0 = scorri verso l'alto (il dito scende); dx > 0 = scorri verso destra (il dito va a sinistra). */
    private fun doScroll() {
        val dx = pendDx; val dy = pendDy
        pendDx = 0; pendDy = 0
        if (dx == 0 && dy == 0) return
        val (w, h) = realScreenSize()
        val cx = w / 2f; val cy = h / 2f
        val path = Path()
        if (dy != 0) {
            val d = min(h * 0.12f * abs(dy), h * 0.4f) / 2f
            val dir = if (dy > 0) 1f else -1f
            path.moveTo(cx, cy - d * dir); path.lineTo(cx, cy + d * dir)
        } else {
            val d = min(w * 0.12f * abs(dx), w * 0.4f) / 2f
            val dir = if (dx > 0) -1f else 1f
            path.moveTo(cx - d * dir, cy); path.lineTo(cx + d * dir, cy)
        }
        dispatchGesture(
            GestureDescription.Builder().addStroke(GestureDescription.StrokeDescription(path, 0, 160)).build(),
            null, null
        )
    }
}
