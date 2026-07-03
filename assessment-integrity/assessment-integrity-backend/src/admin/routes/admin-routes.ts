import { type IRouter, Router } from "express";
import { HTTP_STATUS } from "@/constants/http-status";
import { prisma } from "@/database";
import { auth } from "@/providers/auth";
import { AppError } from "@/utils/app-error";
import {
	createFacultyHandler,
	createStudentHandler,
	deleteUserHandler,
	editUserHandler,
	forceLogoutUserHandler,
	forcePasswordResetHandler,
	getAdminAuditLogsHandler,
	getAgentStatusHandler,
	getAssessmentsComplianceHandler,
	getDashboardStatsHandler,
	getLiveSessionsHandler,
	getSettingsHandler,
	getSocAlertsHandler,
	getSystemHealthHandler,
	getUserLogsHandler,
	getUsersHandler,
	lockUserHandler,
	resetAllStudentRisksHandler,
	resetUserPasswordHandler,
	simulateSecurityEventHandler,
	suspendUserHandler,
	tempSuspendUserHandler,
	toggleTwoFactorHandler,
	triggerSelfHealHandler,
	unlockUserHandler,
	unsuspendUserHandler,
	updateSettingsHandler,
	updateUserRoleHandler,
	verifyEmailHandler,
} from "../controllers/admin-controller";

const router: IRouter = Router();

async function adminMiddleware(req: any, res: any, next: any) {
	const userId = req.headers["x-user-id"];
	let user = null;

	if (userId) {
		user = await prisma.user.findUnique({
			where: { id: userId },
		});
		if (user && (user.role === "admin" || user.role === "support")) {
			req.user = user;
			return next();
		}
	}

	const sessionData = await auth.api.getSession({
		headers: new Headers(req.headers as any),
	});

	if (sessionData && sessionData.user) {
		user = await prisma.user.findUnique({
			where: { id: sessionData.user.id },
		});
		if (user && (user.role === "admin" || user.role === "support")) {
			req.user = user;
			req.session = sessionData.session;
			return next();
		}
	}

	throw new AppError("Unauthorized: Administrator privileges required", HTTP_STATUS.UNAUTHORIZED);
}

// Secure all admin routes using the adminMiddleware
router.use(adminMiddleware);

// GET /api/admin/users
router.get("/users", getUsersHandler);

// GET /api/admin/users/:id/logs
router.get("/users/:id/logs", getUserLogsHandler);

// POST /api/admin/users/:id/suspend
router.post("/users/:id/suspend", suspendUserHandler);

// POST /api/admin/users/:id/unsuspend
router.post("/users/:id/unsuspend", unsuspendUserHandler);

// POST /api/admin/users/:id/temp-suspend
router.post("/users/:id/temp-suspend", tempSuspendUserHandler);

// POST /api/admin/users/:id/role
router.post("/users/:id/role", updateUserRoleHandler);

// DELETE /api/admin/users/:id
router.delete("/users/:id", deleteUserHandler);

// Global settings
router.get("/settings", getSettingsHandler);
router.post("/settings", updateSettingsHandler);

// WAF Security Agent Operations
router.post("/security/reset-risks", resetAllStudentRisksHandler);
router.post("/security/simulate-event", simulateSecurityEventHandler);

// System diagnostics
router.get("/health", getSystemHealthHandler);
router.get("/agents", getAgentStatusHandler);
router.get("/assessments", getAssessmentsComplianceHandler);
router.get("/audit-logs", getAdminAuditLogsHandler);
router.post("/self-heal", triggerSelfHealHandler);
router.get("/dashboard-stats", getDashboardStatsHandler);
router.get("/live-sessions", getLiveSessionsHandler);
router.get("/soc-alerts", getSocAlertsHandler);
// User creation endpoints
router.post("/users/student", createStudentHandler);
router.post("/users/faculty", createFacultyHandler);

// User editing and management endpoints
router.put("/users/:id", editUserHandler);
router.post("/users/:id/lock", lockUserHandler);
router.post("/users/:id/toggle-2fa", toggleTwoFactorHandler);
router.post("/users/:id/verify-email", verifyEmailHandler);
router.post("/users/:id/force-password-reset", forcePasswordResetHandler);

// User force commands
router.post("/users/:id/reset-password", resetUserPasswordHandler);
router.post("/users/:id/force-logout", forceLogoutUserHandler);
router.post("/users/:id/unlock", unlockUserHandler);

export { router as adminRouter };
