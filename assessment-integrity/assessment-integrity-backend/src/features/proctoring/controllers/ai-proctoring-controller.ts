import type { Request, Response } from "express";
import { env } from "../../../config/env";
import { HTTP_STATUS } from "../../../constants/http-status";
import { prisma } from "../../../database";
import { getIO } from "../../../providers/socket";
import { AppError } from "../../../utils/app-error";
import { sendSuccess } from "../../../utils/response";
import { proctorPipeline, sessionManager } from "../services/ai-proctoring-workflow";

/**
 * Helper to query Ollama (Llama 3.2) for the post-exam summary.
 */
async function generateLlamaSummary(
	attemptId: string,
	studentName: string,
	score: number,
	warnings: number,
	timelineText: string,
): Promise<string> {
	const prompt = `
You are the Proctor AI Assistant for the Assessment Integrity platform.
Review the following exam proctoring violation alerts and timeline for a student:
Attempt ID: ${attemptId}
Student Name: ${studentName}
Final Integrity Score: ${score}/100
Warnings: ${warnings}

Timeline Logs:
${timelineText}

Generate a clear, professional, explainable narrative summary for the faculty dashboard.
Include:
1. Behaviour explanation: summarize what occurred (e.g. looking away, tab switching, devices detected).
2. Integrity summary: assess the overall honesty level.
3. Faculty recommendation: suggest whether the exam should be accepted, manually reviewed, or rejected.

Provide only a single, neutral, objective paragraph under 150 words. Do not use headings or bullet points.
`;

	try {
		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), 7000); // 7 sec timeout

		const url = `${env.OLLAMA_BASE_URL.replace(/\/$/, "")}/api/chat`;
		const res = await fetch(url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				model: env.OLLAMA_CHAT_MODEL,
				messages: [{ role: "user", content: prompt }],
				format: "json", // If supported or plain response
				stream: false,
			}),
			signal: controller.signal,
		});

		clearTimeout(timeoutId);

		if (res.ok) {
			const data = (await res.json()) as any;
			const content = data.message?.content;
			if (content) {
				// Parse if JSON or return directly
				try {
					const parsed = JSON.parse(content);
					return parsed.summary || parsed.explanation || content;
				} catch {
					return content;
				}
			}
		}
	} catch (err) {
		console.warn("[Ollama] Failed to contact Llama 3.2 model, using default generator:", err);
	}

	// Fallback heuristic summary
	return `The student completed the examination with a final integrity score of ${score}/100. ${
		warnings > 0
			? `A total of ${warnings} warnings were recorded during telemetry checks, including attention look-aways and/or browser environment tab switching. Manual faculty review of the proctoring logs is recommended.`
			: "No major integrity violations or browser warnings were logged. The attempt appears consistent with standard academic integrity guidelines."
	}`;
}

// 1. POST /api/ai-proctoring/start-session
export async function startSession(req: Request, res: Response): Promise<void> {
	const { attemptId } = req.body;
	if (!attemptId) {
		throw new AppError("Attempt ID is required.", HTTP_STATUS.BAD_REQUEST);
	}

	const attempt = await prisma.assessmentAttempt.findUnique({
		where: { id: attemptId },
	});

	if (!attempt) {
		throw new AppError("Assessment attempt not found.", HTTP_STATUS.NOT_FOUND);
	}

	// Initialize session in-memory state
	sessionManager.initSession(attemptId, attempt.integrityScore, attempt.warningCount);

	// Update proctoring status
	await prisma.assessmentAttempt.update({
		where: { id: attemptId },
		data: {
			proctoringStatus: "NORMAL",
		},
	});

	// Log start timeline event
	await prisma.proctoringTimelineEvent.create({
		data: {
			attemptId,
			event: "EXAM STARTED",
			details: "The assessment attempt and real-time proctoring stream have successfully started.",
		},
	});

	// Emit online status via sockets
	const io = getIO();
	io?.to(`assessment-proctoring-${attempt.assessmentId}`).emit("student-online", {
		attemptId,
		studentName: attempt.studentName,
	});

	sendSuccess(res, { attemptId }, "Proctoring session initialized successfully.", HTTP_STATUS.OK);
}

// 2. POST /api/ai-proctoring/process-frame
export async function processFrame(req: Request, res: Response): Promise<void> {
	const { attemptId, frame, browserEvent, networkDetails } = req.body;

	if (!attemptId) {
		throw new AppError("Attempt ID is required.", HTTP_STATUS.BAD_REQUEST);
	}

	// Execute LangGraph proctoring pipeline
	try {
		const pipelineResult = await proctorPipeline.invoke({
			attemptId,
			frame,
			browserEvent,
			networkDetails,
		});

		const session = sessionManager.getSession(attemptId);
		sendSuccess(
			res,
			{
				attemptId,
				integrityScore: session.integrityScore,
				warningCount: session.warningCount,
				status: session.status,
				violations: pipelineResult.violations || [],
				action: pipelineResult.action || "none",
			},
			"Frame processed successfully.",
			HTTP_STATUS.OK,
		);
	} catch (err: any) {
		console.error("[processFrame] Error in LangGraph execution:", err);
		throw new AppError("Failed to process proctor frame.", HTTP_STATUS.INTERNAL_SERVER_ERROR);
	}
}

// 3. POST /api/ai-proctoring/end-session
export async function endSession(req: Request, res: Response): Promise<void> {
	const { attemptId } = req.body;
	if (!attemptId) {
		throw new AppError("Attempt ID is required.", HTTP_STATUS.BAD_REQUEST);
	}

	const attempt = await prisma.assessmentAttempt.findUnique({
		where: { id: attemptId },
		include: {
			proctoringTimeline: {
				orderBy: { timestamp: "asc" },
			},
		},
	});

	if (!attempt) {
		throw new AppError("Assessment attempt not found.", HTTP_STATUS.NOT_FOUND);
	}

	// Log submit event
	await prisma.proctoringTimelineEvent.create({
		data: {
			attemptId,
			event: "EXAM SUBMITTED",
			details: "Candidate finished and submitted the assessment attempt.",
		},
	});

	// Load timeline events
	const timelineText = attempt.proctoringTimeline
		.map((e) => `[${e.timestamp.toISOString()}] ${e.event}: ${e.details || ""}`)
		.join("\n");

	// Update DB state immediately so proctoring status is SUBMITTED
	const updated = await prisma.assessmentAttempt.update({
		where: { id: attemptId },
		data: {
			proctoringStatus: "SUBMITTED",
			submittedAt: new Date(),
		},
	});

	// Trigger Llama 3.2 summary generation in the background asynchronously
	console.log(`[Ollama] Triggering background summary generation for session: ${attemptId}...`);
	generateLlamaSummary(
		attemptId,
		attempt.studentName,
		attempt.integrityScore,
		attempt.warningCount,
		timelineText,
	)
		.then(async (summary) => {
			console.log(`[Ollama] Summary generated for session: ${attemptId}. Saving to DB...`);
			await prisma.assessmentAttempt.update({
				where: { id: attemptId },
				data: {
					proctoringSummary: summary,
				},
			});
		})
		.catch((err) => {
			console.error(`[Ollama] Failed to generate summary for session: ${attemptId}:`, err);
		});

	// Cleanup session
	sessionManager.removeSession(attemptId);

	// Emit event to faculty
	const io = getIO();
	io?.to(`assessment-proctoring-${attempt.assessmentId}`).emit("student-offline", {
		attemptId,
		status: "SUBMITTED",
	});

	sendSuccess(
		res,
		{ attemptId },
		"Proctoring session ended and report finalized.",
		HTTP_STATUS.OK,
	);
}

// 4. GET /api/ai-proctoring/session/:id
export async function getSession(req: Request, res: Response): Promise<void> {
	const id = req.params.id;
	if (!id || typeof id !== "string") {
		throw new AppError("Attempt/Session ID is required.", HTTP_STATUS.BAD_REQUEST);
	}

	const attempt = await prisma.assessmentAttempt.findUnique({
		where: { id: id as string },
		include: {
			violations: true,
			proctoringTimeline: {
				orderBy: { timestamp: "asc" },
			},
		},
	});

	if (!attempt) {
		throw new AppError("Session attempt not found.", HTTP_STATUS.NOT_FOUND);
	}

	sendSuccess(
		res,
		{
			attemptId: attempt.id,
			studentId: attempt.studentId,
			studentName: attempt.studentName,
			assessmentId: attempt.assessmentId,
			integrityScore: attempt.integrityScore,
			warningCount: attempt.warningCount,
			proctoringStatus: attempt.proctoringStatus,
			currentViolations: attempt.violations.slice(-5).map((v) => v.description),
			timeline: attempt.proctoringTimeline,
			proctoringSummary: attempt.proctoringSummary,
		},
		"Session details fetched successfully.",
		HTTP_STATUS.OK,
	);
}

// 5. GET /api/ai-proctoring/report/:attemptId
export async function getReport(req: Request, res: Response): Promise<void> {
	const attemptId = req.params.attemptId;
	if (!attemptId || typeof attemptId !== "string") {
		throw new AppError("Attempt ID is required.", HTTP_STATUS.BAD_REQUEST);
	}

	const attempt = await prisma.assessmentAttempt.findUnique({
		where: { id: attemptId as string },
		include: {
			proctoringTimeline: {
				orderBy: { timestamp: "asc" },
			},
			violations: true,
		},
	});

	if (!attempt) {
		throw new AppError("Attempt report not found.", HTTP_STATUS.NOT_FOUND);
	}

	sendSuccess(
		res,
		{
			attemptId: attempt.id,
			studentName: attempt.studentName,
			integrityScore: attempt.integrityScore,
			warningCount: attempt.warningCount,
			status: attempt.proctoringStatus,
			timeline: attempt.proctoringTimeline,
			summary: attempt.proctoringSummary,
			violationsCount: attempt.violations.length,
		},
		"Proctoring report details fetched successfully.",
		HTTP_STATUS.OK,
	);
}

// 6. POST /api/ai-proctoring/faculty/resume
export async function facultyResume(req: Request, res: Response): Promise<void> {
	const { attemptId } = req.body;
	if (!attemptId) {
		throw new AppError("Attempt ID is required.", HTTP_STATUS.BAD_REQUEST);
	}

	const attempt = await prisma.assessmentAttempt.findUnique({
		where: { id: attemptId },
	});

	if (!attempt) {
		throw new AppError("Assessment attempt not found.", HTTP_STATUS.NOT_FOUND);
	}

	if (attempt.status === "submitted" || attempt.status === "graded") {
		throw new AppError("Cannot resume a completed/submitted assessment attempt.", HTTP_STATUS.BAD_REQUEST);
	}

	// Update session manager status
	const session = sessionManager.getSession(attemptId);
	session.status = "NORMAL";
	session.consecutiveNoFace = 0;
	session.consecutiveMultipleFaces = 0;
	session.consecutiveLookingAway = 0;

	// Save to DB
	await prisma.assessmentAttempt.update({
		where: { id: attemptId },
		data: {
			proctoringStatus: "NORMAL",
			status: "started", // Resume student ability to save answer
		},
	});

	// Log timeline event
	await prisma.proctoringTimelineEvent.create({
		data: {
			attemptId,
			event: "FACULTY RESUMED EXAM",
			details: "Faculty administrator manually reviewed logs and resumed the examination.",
		},
	});

	// Emit websocket command to student to unlock page
	const io = getIO();
	io?.to(`student-proctoring-${attemptId}`).emit("proctor-action", {
		action: "resume-exam",
		status: "NORMAL",
		message: "Your examination has been manually resumed by the faculty advisor.",
	});

	io?.to(`assessment-proctoring-${attempt.assessmentId}`).emit("proctor-telemetry", {
		attemptId,
		integrityScore: session.integrityScore,
		warningCount: session.warningCount,
		proctoringStatus: "NORMAL",
		currentViolations: [],
	});

	sendSuccess(res, null, "Examination successfully resumed.", HTTP_STATUS.OK);
}

// 7. POST /api/ai-proctoring/faculty/terminate
export async function facultyTerminate(req: Request, res: Response): Promise<void> {
	const { attemptId } = req.body;
	if (!attemptId) {
		throw new AppError("Attempt ID is required.", HTTP_STATUS.BAD_REQUEST);
	}

	const attempt = await prisma.assessmentAttempt.findUnique({
		where: { id: attemptId },
	});

	if (!attempt) {
		throw new AppError("Assessment attempt not found.", HTTP_STATUS.NOT_FOUND);
	}

	if (attempt.status === "submitted" || attempt.status === "graded") {
		throw new AppError("Cannot terminate a completed/submitted assessment attempt.", HTTP_STATUS.BAD_REQUEST);
	}

	// Update session manager status
	const session = sessionManager.getSession(attemptId);
	session.status = "TERMINATED";

	// Update DB attempt status
	await prisma.assessmentAttempt.update({
		where: { id: attemptId },
		data: {
			proctoringStatus: "TERMINATED",
			status: "submitted", // Force submission state
		},
	});

	// Log timeline event
	await prisma.proctoringTimelineEvent.create({
		data: {
			attemptId,
			event: "FACULTY TERMINATED EXAM",
			details:
				"Faculty administrator manually terminated the exam due to severe integrity violations.",
		},
	});

	// Emit socket shutdown
	const io = getIO();
	io?.to(`student-proctoring-${attemptId}`).emit("proctor-action", {
		action: "terminate-exam",
		status: "TERMINATED",
		message: "Your examination has been terminated by the faculty administrator.",
	});

	io?.to(`assessment-proctoring-${attempt.assessmentId}`).emit("proctor-telemetry", {
		attemptId,
		integrityScore: session.integrityScore,
		warningCount: session.warningCount,
		proctoringStatus: "TERMINATED",
		currentViolations: ["Manual termination by Faculty Admin"],
	});

	sendSuccess(res, null, "Examination terminated successfully.", HTTP_STATUS.OK);
}

// 8. POST /api/ai-proctoring/faculty/pause
export async function facultyPause(req: Request, res: Response): Promise<void> {
	const { attemptId } = req.body;
	if (!attemptId) {
		throw new AppError("Attempt ID is required.", HTTP_STATUS.BAD_REQUEST);
	}

	const attempt = await prisma.assessmentAttempt.findUnique({
		where: { id: attemptId },
	});

	if (!attempt) {
		throw new AppError("Assessment attempt not found.", HTTP_STATUS.NOT_FOUND);
	}

	if (attempt.status === "submitted" || attempt.status === "graded") {
		throw new AppError("Cannot suspend a completed/submitted assessment attempt.", HTTP_STATUS.BAD_REQUEST);
	}

	// Update session manager status
	const session = sessionManager.getSession(attemptId);
	session.status = "PAUSED";

	// Update DB attempt status
	await prisma.assessmentAttempt.update({
		where: { id: attemptId },
		data: {
			proctoringStatus: "PAUSED",
		},
	});

	// Log timeline event
	await prisma.proctoringTimelineEvent.create({
		data: {
			attemptId,
			event: "FACULTY PAUSED EXAM",
			details: "Faculty administrator manually suspended/paused the examination.",
		},
	});

	// Emit socket action
	const io = getIO();
	io?.to(`student-proctoring-${attemptId}`).emit("proctor-action", {
		action: "pause-exam",
		status: "PAUSED",
		message: "Your examination has been manually suspended by the faculty administrator.",
	});

	io?.to(`assessment-proctoring-${attempt.assessmentId}`).emit("proctor-telemetry", {
		attemptId,
		integrityScore: session.integrityScore,
		warningCount: session.warningCount,
		proctoringStatus: "PAUSED",
		currentViolations: ["Manual suspension by Faculty Admin"],
	});

	sendSuccess(res, null, "Examination suspended successfully.", HTTP_STATUS.OK);
}
