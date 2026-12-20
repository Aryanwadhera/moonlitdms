package company.moonlit.agent.kiosk

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.graphics.drawable.Drawable
import company.moonlit.agent.graph
import company.moonlit.agent.policy.AppLockdownRunner
import company.moonlit.agent.policy.Policy
import company.moonlit.agent.util.AgentStore

/**
 * The Moonlit launcher at runtime (agent >= 1.6.0). On a locked tablet Home is a small drawer of the tablet's Moonlit
 * apps; each opens in lock task, and the Home button comes back to the drawer. One app can be pinned ("locked in"): Home
 * then goes straight back to it, as the single-app kiosk did, until someone with an unlock code unpins it.
 */
object Launcher {
    /** One drawer tile, icon resolved. */
    class Tile(val entry: AppEntry, val icon: Drawable?)

    fun moonlitPackages(ctx: Context, policy: Policy? = ctx.graph.policy(), store: AgentStore = ctx.graph.store): Set<String> =
        DrawerLogic.moonlitPackages(
            kiosk = policy?.kiosk?.pkg,
            catalog = store.catalogPackages,
            allow = policy?.apps?.allow.orEmpty(),
            own = ctx.packageName,
            exclude = listOfNotNull(AppLockdownRunner.defaultImePackage(ctx)),
        )

    fun isInstalled(ctx: Context, pkg: String): Boolean = ctx.packageManager.getLaunchIntentForPackage(pkg) != null

    /** The pinned app when it is still valid, else null (Home is the drawer). */
    fun pinned(ctx: Context): String? {
        val g = ctx.graph
        return DrawerLogic.effectivePinned(g.store.pinnedPackage, moonlitPackages(ctx), { isInstalled(ctx, it) })
    }

    fun pin(ctx: Context, pkg: String) {
        ctx.graph.store.pinnedPackage = pkg
    }

    fun unpin(ctx: Context) {
        ctx.graph.store.pinnedPackage = null
    }

    /** The drawer tiles, with icons. Does package manager work: call it off the main thread. */
    fun tiles(ctx: Context): List<Tile> {
        val pm = ctx.packageManager
        val g = ctx.graph
        val q = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val infos = runCatching { pm.queryIntentActivities(q, 0) }.getOrDefault(emptyList())
        val entries = infos.map { AppEntry(it.activityInfo.packageName, it.loadLabel(pm).toString()) }
        val picked = DrawerLogic.select(
            entries, moonlitPackages(ctx), g.policy()?.kiosk?.pkg,
            isSuspended = { pkg -> runCatching { g.dpm.isOwner && g.dpm.dpm.isPackageSuspended(g.dpm.admin, pkg) }.getOrDefault(false) },
        )
        return picked.map { Tile(it, runCatching { pm.getApplicationIcon(it.pkg) }.getOrNull()) }
    }

    fun label(ctx: Context, pkg: String): String =
        runCatching { ctx.packageManager.getApplicationLabel(ctx.packageManager.getApplicationInfo(pkg, 0)).toString() }.getOrDefault(pkg)

    /** Opens [pkg] in lock task (outside a session), remembering it as the app in front. */
    fun open(ctx: Context, pkg: String): Boolean {
        val i = ctx.packageManager.getLaunchIntentForPackage(pkg)?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED) ?: return false
        return try {
            ctx.startActivity(i, Kiosk.startOptions(ctx))
            KioskState.kioskLaunchedAt = System.currentTimeMillis()
            KioskState.frontPkg = pkg
            ctx.graph.store.let { it.recentApps = RecentApps.push(it.recentApps, pkg, ctx.packageName) }
            true
        } catch (e: Exception) {
            false
        }
    }

    /** The tablet's own launcher (for Home during a full unlock), or null when there is none besides the agent. */
    fun stockHome(ctx: Context): ComponentName? {
        val pm = ctx.packageManager
        val q = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME)
        val infos = runCatching { pm.queryIntentActivities(q, 0) }.getOrDefault(emptyList())
        val candidates = infos.map {
            val ai = it.activityInfo.applicationInfo
            StockHomeLogic.Candidate(
                pkg = it.activityInfo.packageName,
                cls = it.activityInfo.name,
                isSystem = ai.flags and (ApplicationInfo.FLAG_SYSTEM or ApplicationInfo.FLAG_UPDATED_SYSTEM_APP) != 0,
                priority = it.priority,
            )
        }
        return StockHomeLogic.pick(candidates, ctx.packageName)?.let { ComponentName(it.pkg, it.cls) }
    }

    /** Goes to Home: the stock launcher during a full unlock (it is the preferred HOME then), the agent otherwise. */
    fun goHome(ctx: Context) {
        runCatching { ctx.startActivity(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
    }
}
