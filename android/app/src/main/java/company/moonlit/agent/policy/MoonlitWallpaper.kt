package company.moonlit.agent.policy

import android.app.WallpaperManager
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import company.moonlit.agent.R

/** Pure layout of the generated wallpaper: the logo centered at [LOGO_WIDTH_FRACTION] of the width, aspect preserved. */
object WallpaperLayout {
    const val LOGO_WIDTH_FRACTION = 0.40

    /** left, top, width, height of the logo on a [w] x [h] canvas; zeros when something is not positive. */
    fun logoRect(w: Int, h: Int, imgW: Int, imgH: Int): IntArray {
        if (w <= 0 || h <= 0 || imgW <= 0 || imgH <= 0) return intArrayOf(0, 0, 0, 0)
        var lw = (w * LOGO_WIDTH_FRACTION).toInt().coerceAtLeast(1)
        var lh = (lw.toLong() * imgH / imgW).toInt().coerceAtLeast(1)
        // Very wide screens in portrait never overflow the height.
        if (lh > h) {
            lh = h
            lw = (lh.toLong() * imgW / imgH).toInt().coerceAtLeast(1)
        }
        return intArrayOf((w - lw) / 2, (h - lh) / 2, lw, lh)
    }

    /** Set the wallpaper when the policy wants it and this policy version has not had it yet. */
    fun shouldApply(wanted: Boolean, appliedVersion: Long, version: Long): Boolean = wanted && appliedVersion != version
}

/** Generates and sets the Moonlit wallpaper (solid #111111 with the boot logo) for home and lock screens. */
object MoonlitWallpaper {
    private val BG = Color.parseColor("#111111")

    fun set(ctx: Context) {
        val dm = ctx.resources.displayMetrics
        val wm = WallpaperManager.getInstance(ctx)
        // Use the larger display side for both so rotating the tablet never reveals an edge.
        val side = maxOf(dm.widthPixels, dm.heightPixels)
        val w = maxOf(wm.desiredMinimumWidth, side)
        val h = maxOf(wm.desiredMinimumHeight, side)
        val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
        try {
            val c = Canvas(bmp)
            c.drawColor(BG)
            val logo = BitmapFactory.decodeResource(ctx.resources, R.drawable.boot_logo)
            if (logo != null) {
                // 40% of the current display width, centered on the canvas (the visible area is the canvas center).
                val r = WallpaperLayout.logoRect(dm.widthPixels, dm.heightPixels, logo.width, logo.height)
                val left = (w - r[2]) / 2
                val top = (h - r[3]) / 2
                val dst = android.graphics.Rect(left, top, left + r[2], top + r[3])
                c.drawBitmap(logo, null, dst, Paint(Paint.FILTER_BITMAP_FLAG or Paint.ANTI_ALIAS_FLAG))
                logo.recycle()
            }
            wm.setBitmap(bmp, null, true, WallpaperManager.FLAG_SYSTEM or WallpaperManager.FLAG_LOCK)
        } finally {
            bmp.recycle()
        }
    }
}
