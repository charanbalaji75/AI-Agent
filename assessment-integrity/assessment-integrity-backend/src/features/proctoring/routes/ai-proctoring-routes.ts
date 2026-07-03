import { type IRouter, Router } from "express";
import {
	endSession,
	facultyPause,
	facultyResume,
	facultyTerminate,
	getReport,
	getSession,
	processFrame,
	startSession,
} from "../controllers/ai-proctoring-controller";

const router: IRouter = Router();

// Routes mapped to /api/ai-proctoring
router.post("/start-session", startSession);
router.post("/process-frame", processFrame);
router.post("/end-session", endSession);
router.get("/session/:id", getSession);
router.get("/report/:attemptId", getReport);
router.post("/faculty/resume", facultyResume);
router.post("/faculty/terminate", facultyTerminate);
router.post("/faculty/pause", facultyPause);

export { router as aiProctoringRouter };
