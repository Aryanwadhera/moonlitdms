package company.moonlit.agent.kiosk

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.Gravity
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import company.moonlit.agent.BuildConfig
import company.moonlit.agent.R
import company.moonlit.agent.graph
import company.moonlit.agent.net.ConnState
import company.moonlit.agent.net.Connectivity
import company.moonlit.agent.setup.EnrollActivity
import company.moonlit.agent.sync.AgentService

/**
 * The persistent HOME activity, and the one screen the agent draws itself in normal operation. It is the HOME app, so:
 *  - at boot it shows the startup splash once, then starts the kiosk app in lock task;
 *  - while the kiosk app is not installed it shows the Setup screen (the agent installs the kiosk app on its own);
 *  - a Home press while the kiosk runs shows the read-only Device panel (no PIN);
 *  - while unlocked it is the unlocked home screen (banner, Lock now / Extend, grid of apps).
 * There is no web page anywhere: the kiosk is always a native app.
 */
class HomeActivity : AppCompatActivity() {
    private val handler = Handler(Looper.getMainLooper())
    private lateinit var root: FrameLayout
    private lateinit var statusPage: LinearLayout
    private lateinit var statusText: TextView
    private lateinit var enrollButton: Button
    private lateinit var setup: SetupView
    private lateinit var panel: DevicePageView
    private lateinit var drawer: DrawerView
    private lateinit var support: SupportView
    private var splash: View? = null
    private var splashing = false
    private var panelOpen = false
    private var forceRelaunch = false
    private var openPkg: String? = null
    private var lastTouchAt = System.currentTimeMillis()
    private var panelRefreshedAt = 0L
    private val taps = CornerTapDetector()
    private val launchTimes = ArrayDeque<Long>()
    private val routeRunnable = Runnable { route() }
    private val launchRunnable = Runnable { launchKiosk() }

    @SuppressLint("ClickableViewAccessibility")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        onBackPressedDispatcher.addCallback(this, object : androidx.activity.OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {} // HOME never finishes
        })
        root = FrameLayout(this).apply { setBackgroundColor(Brand.BG) }

        statusPage = Brand.page(this).apply { gravity = Gravity.CENTER }
        statusPage.addView(Brand.dot(this, 48))
        statusText = Brand.text(this, "", 24f, face = Brand.SANS_LIGHT)
        statusPage.addView(statusText)
        enrollButton = Brand.button(this, "Enroll this device") { startActivity(Intent(this, EnrollActivity::class.java)) }
        statusPage.addView(enrollButton, LinearLayout.LayoutParams(Brand.dp(this, 260), Brand.dp(this, 56)).apply { topMargin = Brand.dp(this@HomeActivity, 24) })

        setup = SetupView(
            this,
            onRetry = { KioskSetup.wake.trySend(Unit) },
            onUnlock = { if (HomeRouter.exitNeedsCode(graph.supportCodes().isNotEmpty())) openPin() else setup.say(HomeRouter.NO_CODE_MESSAGE) },
            onDeviceInfo = { panelOpen = true; route() },
            onCheckNow = { checkConnectivityNow() },
            onWifi = { openWifiPanel() },
            onHelp = { openHelp() },
        )
        panel = DevicePageView(this, onBack = { backToKiosk() }, onSync = { syncNow() }, onUnlock = { staffExit() }, onShowAllApps = { askUnpin() }, onSettings = { openSettingsPin() }, onHelp = { openHelp() })
        drawer = DrawerView(
            this,
            onOpen = { pkg -> openApp(pkg) },
            onPinAsk = { pkg, label -> askPin(pkg, label) },
            onDevice = { panelOpen = true; route() },
            onWifi = { openWifiPanel() },
        )
        support = SupportView(
            this,
            revoked = { graph.store.revoked },
            onSettings = { openSettings(Settings.ACTION_SETTINGS) },
            onWifi = { openSettings(Settings.ACTION_WIFI_SETTINGS) },
            onSync = { AgentService.requestSync(this) },
            onReenroll = { startActivity(Intent(this, EnrollActivity::class.java)) },
            onReturn = { Kiosk.launch(this, graph.policy()) },
            onLockNow = { SupportSession.end(this) },
            onExtend = { SupportSession.extend(this); route() },
            onDeviceDetails = { if (Kiosk.unlockedNow(this)) startActivity(Intent(this, DeviceDetailsActivity::class.java)) },
            onHelp = { openHelp() },
        )
        for (v in listOf(statusPage, setup.view, panel.view, support.view, drawer.view)) {
            v.visibility = View.GONE
            root.addView(v, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        }

        // Hidden hot zone, bottom-right. Seven quick taps open the support PIN prompt.
        val zone = View(this)
        zone.setOnTouchListener { _, ev ->
            if (ev.action == MotionEvent.ACTION_DOWN && taps.onTap(System.currentTimeMillis())) openPin()
            true
        }
        val size = Brand.dp(this, 96)
        root.addView(zone, FrameLayout.LayoutParams(size, size, Gravity.BOTTOM or Gravity.END))
        setContentView(root)

        graph.network.start()
        consumeIntent(intent)
        maybeShowSplash()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        consumeIntent(intent)
    }

    private fun consumeIntent(i: Intent?) {
        if (i?.getBooleanExtra(EXTRA_RELAUNCH, false) == true) {
            forceRelaunch = true
            panelOpen = false
            // The agent itself is sending Home to the locked start (relock, update, lost mode off): the drawer, no code.
            KioskState.frontPkg = null
            i.removeExtra(EXTRA_RELAUNCH)
        }
        i?.getStringExtra(EXTRA_OPEN)?.let {
            openPkg = it
            i.removeExtra(EXTRA_OPEN)
        }
    }

    override fun onResume() {
        super.onResume()
        KioskState.agentScreenVisible = true
        lastTouchAt = System.currentTimeMillis()
        if (!splashing) route()
    }

    override fun onPause() {
        KioskState.agentScreenVisible = false
        handler.removeCallbacks(routeRunnable)
        handler.removeCallbacks(launchRunnable)
        super.onPause()
    }

    override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
        lastTouchAt = System.currentTimeMillis()
        return super.dispatchTouchEvent(ev)
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        lastTouchAt = System.currentTimeMillis()
        return super.dispatchKeyEvent(event)
    }

    // ---- startup splash ----

    private fun maybeShowSplash() {
        val store = graph.store
        val boot = BootId.current(this)
        if (!SplashLogic.shouldShow(boot, store.lastSplashBootId)) return
        store.lastSplashBootId = boot
        val dm = resources.displayMetrics
        val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeResource(resources, R.drawable.boot_logo, opts)
        val (w, h) = SplashLogic.fit(dm.widthPixels, dm.heightPixels, opts.outWidth, opts.outHeight)
        val layer = FrameLayout(this).apply { setBackgroundColor(Brand.BG); isClickable = true }
        if (w > 0 && h > 0) {
            val img = ImageView(this).apply {
                setImageResource(R.drawable.boot_logo)
                scaleType = ImageView.ScaleType.FIT_CENTER
                contentDescription = null
            }
            layer.addView(img, FrameLayout.LayoutParams(w, h, Gravity.CENTER))
        }
        root.addView(layer, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        splash = layer
        splashing = true
        handler.postDelayed({
            splashing = false
            splash?.let { root.removeView(it) }
            splash = null
            if (KioskState.agentScreenVisible) route()
        }, SplashLogic.DURATION_MS)
    }

    // ---- actions ----

    private fun openPin() {
        // With no exit code the PIN screen itself explains how to get one.
        startActivity(Intent(this, PinActivity::class.java), Kiosk.startOptions(this))
    }

    /** Opens an app from the drawer, in lock task. */
    private fun openApp(pkg: String) {
        // No routing ticks while the app opens: Home stays out of the way until it is resumed again.
        handler.removeCallbacks(routeRunnable)
        if (!Launcher.open(this, pkg)) {
            drawer.invalidateTiles()
            route()
        }
    }

    /** Touch and hold on a drawer app: lock it in. Leaving it again needs an unlock code ("Show all apps" on the Device page). */
    private fun askPin(pkg: String, label: String) {
        android.app.AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
            .setTitle("Lock in $label?")
            .setMessage("This tablet will stay on $label, even after a restart. To show all apps again, open Device and tap Show all apps. That needs an unlock code.")
            .setPositiveButton("Lock in") { _, _ ->
                Launcher.pin(this, pkg)
                forceRelaunch = true
                route()
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    /** "Show all apps" on the Device page: an unlock code unpins the app. */
    private fun askUnpin() {
        startActivity(Intent(this, PinActivity::class.java).putExtra(PinActivity.EXTRA_PURPOSE, PinActivity.PURPOSE_DRAWER), Kiosk.startOptions(this))
    }

    /** Store Lock settings (the swipe-up switch), behind a store or staff code. */
    private fun openSettingsPin() {
        startActivity(Intent(this, PinActivity::class.java).putExtra(PinActivity.EXTRA_PURPOSE, PinActivity.PURPOSE_SETTINGS), Kiosk.startOptions(this))
    }

    private fun staffExit() {
        if (HomeRouter.exitNeedsCode(graph.supportCodes().isNotEmpty())) openPin() else panel.say(HomeRouter.NO_CODE_MESSAGE)
    }

    private fun syncNow() {
        AgentService.requestSync(this)
        panel.say("Syncing…")
    }

    private fun openHelp() {
        startActivity(Intent(this, HelpActivity::class.java), Kiosk.startOptions(this))
    }

    private fun openWifiPanel() {
        startActivity(Intent(this, company.moonlit.agent.wifi.WifiPanelActivity::class.java), Kiosk.startOptions(this))
    }

    /** Setup's "Check now": shows the connectivity state (never silent when offline), re-validates it and wakes the install loop. */
    private fun checkConnectivityNow() {
        val net = graph.network
        net.recheck()
        val s = net.snapshot()
        val text = Connectivity.describe(s.state, s.ssid)
        setup.say(if (s.state == ConnState.ONLINE) "$text. Checking again…" else "$text. Trying again…")
        KioskSetup.wake.trySend(Unit)
        AgentService.requestSync(this)
    }

    private fun backToKiosk() {
        panelOpen = false
        forceRelaunch = true
        route()
    }

    private fun openSettings(action: String) {
        runCatching { startActivity(Intent(action).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
    }

    // ---- routing ----

    private fun show(v: View) {
        for (x in listOf(statusPage, setup.view, panel.view, support.view, drawer.view)) x.visibility = if (x === v) View.VISIBLE else View.GONE
        // The drawer and the Device page use the light Moonlit design system; the rest is still dark.
        Ui.systemBars(this, v === drawer.view || v === panel.view)
    }

    private fun showStatus(text: String, enroll: Boolean = false) {
        statusText.text = text
        enrollButton.visibility = if (enroll) View.VISIBLE else View.GONE
        show(statusPage)
    }

    private fun route() {
        handler.removeCallbacks(routeRunnable)
        val g = graph
        val store = g.store
        val now = System.currentTimeMillis()
        val policy = g.policy()
        val pkg = policy?.kiosk?.pkg
        val installed = pkg != null && packageManager.getLaunchIntentForPackage(pkg) != null
        val relaunch = forceRelaunch
        val r = HomeRouter.decide(
            lost = store.lostMode,
            enrolled = store.isEnrolled,
            kioskInstalled = installed,
            supportActive = SupportSession.isActive(this),
            forceRelaunch = relaunch,
            panelOpen = panelOpen,
            kioskLaunchedAt = KioskState.kioskLaunchedAt,
            nowMs = now,
            openHome = policy?.isOpenHome == true,
            fullSession = store.fullSession,
            pinned = Launcher.pinned(this) != null,
        )
        forceRelaunch = false
        if (r != HomeRoute.PANEL) panelOpen = false
        when (r) {
            HomeRoute.LOST -> startActivity(Intent(this, LostActivity::class.java), Kiosk.lockTaskOptions())
            HomeRoute.NOT_ENROLLED -> showStatus("Moonlit Agent\nNot enrolled yet", enroll = g.dpm.isOwner || BuildConfig.DEBUG)
            HomeRoute.SETUP -> {
                show(setup.view)
                setup.render(now)
                // Only while locked: an unlocked session routes to SUPPORT before this, so lock task is never re-entered then.
                enterLockTaskIfNeeded()
                handler.postDelayed(routeRunnable, 1_000)
            }
            HomeRoute.SUPPORT -> {
                show(support.view)
                val left = SupportTiming.remainingMs(store.supportUntil, now)
                if (left <= 0) {
                    SupportSession.end(this)
                } else {
                    // Lock task is off while unlocked (the allowlist is empty); stop it here too in case this task was pinned.
                    runCatching { stopLockTask() }
                    val who = store.supportCodeLabel ?: if (store.supportBy == "remote") SupportTiming.REMOTE_LABEL else SupportCodes.DEVICE_LABEL
                    support.render(left, SupportTiming.unlockedText(who, store.supportUntil), now)
                    handler.postDelayed(routeRunnable, 1_000)
                }
            }
            HomeRoute.FULL -> {
                // Full unlock: the unlocked app grid is Home. No kiosk redirect, no relaunch, no lock task.
                show(support.view)
                runCatching { stopLockTask() }
                support.renderFull(now)
                handler.postDelayed(routeRunnable, 5_000)
            }
            HomeRoute.OPEN_HOME -> {
                show(support.view)
                runCatching { stopLockTask() }
                support.renderOpen(now)
                handler.postDelayed(routeRunnable, 5_000)
            }
            HomeRoute.DRAWER -> {
                val open = openPkg
                openPkg = null
                show(drawer.view)
                // The drawer is in front: no app is (Back out of an app lands here with no code).
                KioskState.frontPkg = null
                // Only while locked: an unlocked session routes to SUPPORT/FULL before this.
                enterLockTaskIfNeeded()
                drawer.render(now)
                if (open != null && Launcher.open(this, open)) return
                handler.postDelayed(routeRunnable, 1_000)
            }
            HomeRoute.PANEL -> {
                if (!panelOpen) {
                    panelOpen = true
                    panelRefreshedAt = 0
                    lastTouchAt = now
                    panel.say("")
                }
                val pinned = Launcher.pinned(this)
                panel.setPinned(pinned != null)
                panel.setBackLabel(
                    when {
                        !installed -> "Back"
                        pinned != null -> "Back to ${Launcher.label(this, pinned)}"
                        else -> "Back to apps"
                    },
                )
                show(panel.view)
                if (now - lastTouchAt >= HomeRouter.PANEL_IDLE_MS) {
                    backToKiosk()
                    return
                }
                if (now - panelRefreshedAt >= 3_000) {
                    panelRefreshedAt = now
                    panel.refresh()
                }
                handler.postDelayed(routeRunnable, 1_000)
            }
            HomeRoute.LAUNCH_KIOSK -> launchKioskThrottled()
        }
    }

    /**
     * Enters lock task only when the tablet is not in it yet. Calling startLockTask again while locked moves this task to
     * the front, which could pull Home back over an app that is just opening.
     */
    private fun enterLockTaskIfNeeded() {
        if (SupportSession.isActive(this) || !graph.dpm.dpm.isLockTaskPermitted(packageName)) return
        val am = getSystemService(android.app.ActivityManager::class.java)
        if (am.lockTaskModeState != android.app.ActivityManager.LOCK_TASK_MODE_NONE) return
        runCatching { startLockTask() }
    }

    private fun launchKioskThrottled() {
        val now = System.currentTimeMillis()
        while (launchTimes.isNotEmpty() && now - launchTimes.first() > 30_000) launchTimes.removeFirst()
        // A crash-looping kiosk must not spin the CPU: after 5 launches in 30s, wait 5s between tries.
        val delay = if (launchTimes.size >= 5) 5_000L else 250L
        showStatus("Starting ${(Launcher.pinned(this) ?: graph.policy()?.kiosk?.pkg)?.let { Launcher.label(this, it) } ?: "Passport OS"}…")
        handler.removeCallbacks(launchRunnable)
        handler.postDelayed(launchRunnable, delay)
    }

    private fun launchKiosk() {
        launchTimes.addLast(System.currentTimeMillis())
        if (!Kiosk.launch(this, graph.policy())) route()
    }

    companion object {
        const val EXTRA_RELAUNCH = "relaunch"
        /** With the relaunch intent: open this app from the drawer (restart_kiosk_app), when nothing is pinned. */
        const val EXTRA_OPEN = "open"

        /** An internal intent that sends Home straight to the kiosk app (not to the Device panel). */
        fun relaunchIntent(ctx: Context): Intent =
            Intent(ctx, HomeActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP).putExtra(EXTRA_RELAUNCH, true)
    }
}
