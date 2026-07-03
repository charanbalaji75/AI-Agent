import { Annotation, StateGraph } from "@langchain/langgraph";
import * as tf from "@tensorflow/tfjs-core";
import * as cocoSsd from "@tensorflow-models/coco-ssd";
import * as faceapi from "@vladmandic/face-api/dist/face-api.esm-nobundle.js";
import { env } from "../../../config/env";
import { prisma } from "../../../database";
import { getIO } from "../../../providers/socket";
import { base64ToTensor, initFaceApi } from "./proctoring-service";

// --- STATE MANAGEMENT ---
export interface ProctoringSession {
	attemptId: string;
	consecutiveNoFace: number;
	consecutiveMultipleFaces: number;
	consecutiveLookingAway: number;
	consecutiveTalking: number;
	consecutiveEyesClosed: number;
	warningCount: number;
	lastSeenFaceTime: number;
	tabSwitchCount: number;
	status: "NORMAL" | "WARNING" | "PAUSED" | "UNDER_REVIEW" | "TERMINATED" | "SUBMITTED";
	integrityScore: number;
}

class ProctoringSessionManager {
	private sessions = new Map<string, ProctoringSession>();

	public getSession(attemptId: string): ProctoringSession {
		if (!this.sessions.has(attemptId)) {
			this.sessions.set(attemptId, {
				attemptId,
				consecutiveNoFace: 0,
				consecutiveMultipleFaces: 0,
				consecutiveLookingAway: 0,
				consecutiveTalking: 0,
				consecutiveEyesClosed: 0,
				warningCount: 0,
				lastSeenFaceTime: Date.now(),
				tabSwitchCount: 0,
				status: "NORMAL",
				integrityScore: 100,
			});
		}
		return this.sessions.get(attemptId)!;
	}

	public initSession(attemptId: string, initialScore = 100, warningCount = 0): ProctoringSession {
		const session = {
			attemptId,
			consecutiveNoFace: 0,
			consecutiveMultipleFaces: 0,
			consecutiveLookingAway: 0,
			consecutiveTalking: 0,
			consecutiveEyesClosed: 0,
			warningCount,
			lastSeenFaceTime: Date.now(),
			tabSwitchCount: 0,
			status: "NORMAL" as const,
			integrityScore: initialScore,
		};
		this.sessions.set(attemptId, session);
		return session;
	}

	public updateSession(attemptId: string, updates: Partial<ProctoringSession>): ProctoringSession {
		const session = this.getSession(attemptId);
		Object.assign(session, updates);
		return session;
	}

	public removeSession(attemptId: string) {
		this.sessions.delete(attemptId);
	}
}

export const sessionManager = new ProctoringSessionManager();

// --- TENSORFLOW MODELS INITIALIZATION ---
let cocoModel: cocoSsd.ObjectDetection | null = null;
let isCocoLoading = false;

export async function initCocoSsd() {
	if (cocoModel) return;
	if (isCocoLoading) {
		while (isCocoLoading) {
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		return;
	}
	isCocoLoading = true;
	try {
		console.log("[COCO-SSD] Loading object detection model...");
		// Load model. By default it uses Mobilenet V2.
		cocoModel = await cocoSsd.load({ base: "mobilenet_v2" });
		console.log("[COCO-SSD] Model loaded successfully.");
	} catch (err) {
		console.error("[COCO-SSD] Failed to load model:", err);
		throw err;
	} finally {
		isCocoLoading = false;
	}
}

// --- HELPER MATH FUNCTIONS ---
function dist(p1: faceapi.Point, p2: faceapi.Point): number {
	return Math.sqrt((p1.x - p2.x) ** 2 + (p1.y - p2.y) ** 2);
}

// Calculate Eye Aspect Ratio (EAR)
function calculateEAR(eyeLandmarks: faceapi.Point[]): number {
	// Landmarks indices for eye (0 to 5):
	// 0: left corner, 1-2: top eyelids, 3: right corner, 4-5: bottom eyelids
	const p2_p6 = dist(eyeLandmarks[1], eyeLandmarks[5]);
	const p3_p5 = dist(eyeLandmarks[2], eyeLandmarks[4]);
	const p1_p4 = dist(eyeLandmarks[0], eyeLandmarks[3]);
	return (p2_p6 + p3_p5) / (2.0 * p1_p4);
}

// Calculate Mouth Aspect Ratio (MAR)
function calculateMAR(mouthLandmarks: faceapi.Point[]): number {
	// landmarks for inner lips or outer lips
	// We can use corner to corner width and top-to-bottom height
	// mouthLandmarks has 20 points (outer: 48-59, inner: 60-67)
	// Let's use outer lips: index 0 (left corner), 6 (right corner), 3 (top outer), 9 (bottom outer)
	const vertical = dist(mouthLandmarks[3], mouthLandmarks[9]);
	const horizontal = dist(mouthLandmarks[0], mouthLandmarks[6]);
	return vertical / horizontal;
}

// --- LANGGRAPH WORKFLOW SETUP ---

// Define State Annotation
const ProctorState = Annotation.Root({
	attemptId: Annotation<string>(),
	frame: Annotation<string | undefined>(),
	browserEvent: Annotation<string | undefined>(),
	networkDetails: Annotation<any | undefined>(),
	faceResult: Annotation<any>(),
	objects: Annotation<any[]>(),
	violations: Annotation<any[]>(),
	scoreDeductions: Annotation<number>(),
	newIntegrityScore: Annotation<number>(),
	action: Annotation<"none" | "warning" | "pause">(),
	statusMessage: Annotation<string>(),
});

// Node 1: Face Analysis
async function faceAnalysisNode(state: typeof ProctorState.State) {
	if (!state.frame) {
		return { faceResult: { detected: false, message: "No frame provided" } };
	}

	await initFaceApi();
	let tensor: tf.Tensor3D | null = null;
	try {
		tensor = base64ToTensor(state.frame);
		const detections = await faceapi
			.detectAllFaces(tensor as any, new faceapi.TinyFaceDetectorOptions({ inputSize: 224 }))
			.withFaceLandmarks();

		if (detections.length === 0) {
			return { faceResult: { detected: false, count: 0 } };
		}

		if (detections.length > 1) {
			return { faceResult: { detected: true, count: detections.length } };
		}

		const face = detections[0];
		const landmarks = face.landmarks;
		const points = landmarks.positions; // Array of 68 points

		// Nose bridge: index 27, nose tip: index 30
		// Jaw edge left: index 0, jaw edge right: index 16
		const leftEdge = points[0];
		const rightEdge = points[16];
		const noseBridge = points[27];
		const noseTip = points[30];
		const chin = points[8];

		// 1. Head Pose (Yaw - Left/Right)
		const leftDist = noseTip.x - leftEdge.x;
		const rightDist = rightEdge.x - noseTip.x;
		const yawRatio = leftDist / rightDist;

		let attention = "Front";
		if (yawRatio < 0.6) {
			attention = "Looking Right";
		} else if (yawRatio > 1.7) {
			attention = "Looking Left";
		}

		// 2. Head Pose (Pitch - Up/Down)
		const noseToBridge = noseTip.y - noseBridge.y;
		const noseToChin = chin.y - noseTip.y;
		const pitchRatio = noseToBridge / noseToChin;

		if (pitchRatio < 0.22) {
			attention = "Looking Up";
		} else if (pitchRatio > 0.65) {
			attention = "Looking Down";
		}

		// 3. Eyes Closed (EAR)
		// Left eye landmarks: positions 36 to 41
		const leftEye = points.slice(36, 42);
		const rightEye = points.slice(42, 48);
		const leftEAR = calculateEAR(leftEye);
		const rightEAR = calculateEAR(rightEye);
		const avgEAR = (leftEAR + rightEAR) / 2.0;

		const eyesClosed = avgEAR < 0.16;

		// 4. Talking (MAR)
		// Mouth landmarks: positions 48 to 67
		const mouth = points.slice(48, 68);
		const mar = calculateMAR(mouth);
		const talking = mar > 0.35;

		// 5. Hand near face detection heuristic:
		// If the distance from jaw landmarks to chin is distorted or face-api score is low?
		// We will do actual hand check in Object Detection COCO-SSD node, but can set landmarks metadata.

		return {
			faceResult: {
				detected: true,
				count: 1,
				attention,
				eyesClosed,
				talking,
				mar,
				ear: avgEAR,
				box: face.detection.box,
			},
		};
	} catch (err: any) {
		console.error("[FaceAnalysisNode] Error:", err);
		return { faceResult: { detected: false, error: err.message } };
	} finally {
		if (tensor) tf.dispose(tensor);
	}
}

// Node 2: Object Analysis
async function objectAnalysisNode(state: typeof ProctorState.State) {
	if (!state.frame) {
		return { objects: [] };
	}

	await initCocoSsd();
	let tensor: tf.Tensor3D | null = null;
	try {
		tensor = base64ToTensor(state.frame);
		const predictions = await cocoModel!.detect(tensor as any);

		// Map coco classes to target proctor classes
		// Targeted: mobile phone, book, laptop, keyboard, mouse, cell phone, backpack, handbag, umbrella
		const mappedObjects = predictions.map((p) => {
			let mappedClass = p.class;
			if (p.class === "cell phone" || p.class === "phone") {
				mappedClass = "Mobile Phone";
			} else if (p.class === "book" || p.class === "paper") {
				mappedClass = "Book";
			} else if (p.class === "laptop") {
				mappedClass = "Tablet/Notebook";
			}
			return {
				class: mappedClass,
				originalClass: p.class,
				score: p.score,
				bbox: p.bbox,
			};
		});

		return { objects: mappedObjects };
	} catch (err) {
		console.error("[ObjectAnalysisNode] Error:", err);
		return { objects: [] };
	} finally {
		if (tensor) tf.dispose(tensor);
	}
}

// Node 3: Browser Event Analysis
async function browserAnalysisNode(state: typeof ProctorState.State) {
	const violations: any[] = [];

	if (state.browserEvent) {
		const type = state.browserEvent;
		let description = `Browser event logged: ${type}`;
		let severity = "low";
		let penalty = 0;

		if (type === "tab-switch") {
			description = "Candidate switched browser tabs or minimized the assessment environment.";
			severity = "medium";
			penalty = 5;
		} else if (type === "window-minimize") {
			description = "Assessment window was minimized.";
			severity = "medium";
			penalty = 5;
		} else if (type === "fullscreen-exit") {
			description = "Candidate exited fullscreen monitoring mode.";
			severity = "medium";
			penalty = 5;
		} else if (type === "copy") {
			description = "Unauthorized content copying event registered.";
			severity = "low";
			penalty = 2;
		} else if (type === "paste") {
			description = "Unauthorized content pasting event registered.";
			severity = "low";
			penalty = 2;
		} else if (type === "right-click") {
			description = "Attempted right-click menu activation.";
			severity = "low";
			penalty = 2;
		} else if (type === "devtools") {
			description = "Developer tools console access detected!";
			severity = "high";
			penalty = 50;
		}

		violations.push({
			type,
			severity,
			description,
			riskScore: penalty,
		});
	}

	if (state.networkDetails) {
		const { status, latency } = state.networkDetails;
		if (status === "Slow" || status === "Poor") {
			violations.push({
				type: "slow-network",
				severity: "low",
				description: `Slow connection detected: latency ${latency} ms.`,
				riskScore: 2,
			});
		} else if (status === "Offline") {
			violations.push({
				type: "internet-disconnect",
				severity: "high",
				description: "Candidate connection is offline.",
				riskScore: 10,
			});
		}
	}

	return { violations };
}

// Node 4: Risk Evaluation (Warning Engine & Integrity Score calculation)
async function riskEvaluationNode(state: typeof ProctorState.State) {
	const { attemptId, faceResult, objects, violations: browserViolations } = state;
	const session = sessionManager.getSession(attemptId);
	const finalViolations: any[] = [...browserViolations];
	let scoreDeductions = 0;

	// 1. Process Face Detections
	if (faceResult.detected === false) {
		// Face missing
		session.consecutiveNoFace += 1;
		session.consecutiveMultipleFaces = 0;
		session.consecutiveLookingAway = 0;

		// Temporal warning rules
		if (session.consecutiveNoFace === 3) {
			finalViolations.push({
				type: "no-face",
				severity: "medium",
				description: "Proctor warning: No face detected in the live camera feed.",
				riskScore: 10,
			});
		} else if (session.consecutiveNoFace > 3 && Date.now() - session.lastSeenFaceTime >= 5000) {
			// Missing for 5+ seconds -> Pause Exam
			session.status = "PAUSED";
			finalViolations.push({
				type: "no-face-pause",
				severity: "high",
				description: "Exam paused: Candidate absent from camera feed for more than 5 seconds.",
				riskScore: 0, // Pausing itself is the action
			});
		}
	} else if (faceResult.detected === true && faceResult.count > 1) {
		// Multiple faces detected
		session.consecutiveMultipleFaces += 1;
		session.consecutiveNoFace = 0;
		session.consecutiveLookingAway = 0;
		session.lastSeenFaceTime = Date.now();

		if (session.consecutiveMultipleFaces === 2) {
			finalViolations.push({
				type: "multiple-faces",
				severity: "medium",
				description: "Proctor warning: Multiple individuals detected in webcam stream.",
				riskScore: 25,
			});
		} else if (session.consecutiveMultipleFaces >= 3) {
			session.status = "PAUSED";
			finalViolations.push({
				type: "multiple-faces-pause",
				severity: "high",
				description: "Exam paused: Persistent multiple faces detected in frame.",
				riskScore: 0,
			});
		}
	} else {
		// Exactly one face detected
		session.consecutiveNoFace = 0;
		session.consecutiveMultipleFaces = 0;
		session.lastSeenFaceTime = Date.now();

		// Check Head Pose Attention
		if (faceResult.attention !== "Front") {
			session.consecutiveLookingAway += 1;

			// Trigger warning after 4 consecutive frames (several frames smoothing)
			if (session.consecutiveLookingAway === 4) {
				finalViolations.push({
					type: "gaze-away",
					severity: "low",
					description: `Gaze away alert: student looking away (${faceResult.attention}).`,
					riskScore: 3,
				});
			}
		} else {
			session.consecutiveLookingAway = 0;
		}

		// Check behavior flags: Talking / Sleeping / Covered Face
		if (faceResult.talking) {
			session.consecutiveTalking += 1;
			if (session.consecutiveTalking === 4) {
				finalViolations.push({
					type: "talking",
					severity: "medium",
					description: "Student is actively speaking or continuous lip movement detected.",
					riskScore: 8,
				});
			}
		} else {
			session.consecutiveTalking = 0;
		}

		if (faceResult.eyesClosed) {
			session.consecutiveEyesClosed += 1;
			if (session.consecutiveEyesClosed === 4) {
				finalViolations.push({
					type: "sleeping",
					severity: "medium",
					description: "Student eyes closed for a prolonged period. Sleeping suspected.",
					riskScore: 10,
				});
			}
		} else {
			session.consecutiveEyesClosed = 0;
		}
	}

	// 2. Process Object Detections
	if (objects && objects.length > 0) {
		// Check if hand covers face or forbidden objects
		const hasHandNearFace = objects.some(
			(o) =>
				o.class === "hand" ||
				(o.class === "person" &&
					faceResult.detected &&
					faceResult.box &&
					// custom bounding box overlap check if both exist (hand bounding box overlap face box)
					false),
		);

		for (const obj of objects) {
			if (obj.class === "Mobile Phone" && obj.score > 0.4) {
				finalViolations.push({
					type: "phone-detected",
					severity: "high",
					description: "Mobile phone device detected in camera frame.",
					riskScore: 20,
				});
			} else if (obj.class === "Book" && obj.score > 0.4) {
				finalViolations.push({
					type: "book-detected",
					severity: "medium",
					description: "Book, notebook, or sheet paper detected in workspace.",
					riskScore: 15,
				});
			} else if (obj.class === "Tablet/Notebook" && obj.score > 0.4) {
				finalViolations.push({
					type: "tablet-detected",
					severity: "high",
					description: "Tablet or secondary computer screen observed.",
					riskScore: 15,
				});
			} else if (
				(obj.class === "headphones" || obj.class === "earbuds" || obj.class === "headset") &&
				obj.score > 0.4
			) {
				finalViolations.push({
					type: "headphones-detected",
					severity: "high",
					description: "Headphones or audio earphones detected on student.",
					riskScore: 15,
				});
			}
		}
	}

	// Check stateful tab switching rules
	if (state.browserEvent === "tab-switch") {
		session.tabSwitchCount += 1;
		if (session.tabSwitchCount === 1) {
			session.status = "WARNING";
		} else if (session.tabSwitchCount === 2) {
			session.status = "WARNING";
		} else if (session.tabSwitchCount >= 3) {
			session.status = "PAUSED";
			finalViolations.push({
				type: "tab-switch-pause",
				severity: "critical",
				description: "Exam paused: Student exceeded maximum allowed tab switches (3 times).",
				riskScore: 0,
			});
		}
	}

	// Accumulate warning count for violations that add risk
	let newWarnings = 0;
	for (const v of finalViolations) {
		scoreDeductions += v.riskScore;
		if (v.severity === "medium" || v.severity === "high" || v.severity === "critical") {
			newWarnings += 1;
		}
	}

	session.warningCount += newWarnings;
	session.integrityScore = Math.max(0, session.integrityScore - scoreDeductions);

	// If status was paused by any rule, reflect in session
	let action: "none" | "warning" | "pause" = "none";
	if (session.status === "PAUSED") {
		action = "pause";
	} else if (finalViolations.length > 0) {
		action = "warning";
	}

	return {
		violations: finalViolations,
		scoreDeductions,
		newIntegrityScore: session.integrityScore,
		action,
		statusMessage: session.status,
	};
}

// Node 5: Persistence and Notification
async function persistenceAndNotificationNode(state: typeof ProctorState.State) {
	const { attemptId, violations, newIntegrityScore, action, statusMessage } = state;
	const io = getIO();
	const session = sessionManager.getSession(attemptId);

	// 1. Fetch Attempt
	const attempt = await prisma.assessmentAttempt.findUnique({
		where: { id: attemptId },
	});

	if (!attempt) {
		return { statusMessage: "Attempt not found in DB" };
	}

	// 2. Persist Violations & Create timeline logs
	if (violations.length > 0) {
		for (const v of violations) {
			// Save ViolationAlert
			await prisma.violationAlert.create({
				data: {
					attemptId,
					type: v.type,
					severity: v.severity,
					description: v.description,
					riskScore: v.riskScore,
				},
			});

			// Save Timeline Event
			await prisma.proctoringTimelineEvent.create({
				data: {
					attemptId,
					event: v.type.toUpperCase().replace("-", " "),
					details: v.description,
				},
			});
		}
	}

	// Check state status transitions
	let finalStatus = attempt.proctoringStatus;
	if (action === "pause") {
		finalStatus = "PAUSED";
	} else if (action === "warning" && finalStatus !== "PAUSED") {
		finalStatus = "WARNING";
	}

	// Update Attempt DB state
	const updatedAttempt = await prisma.assessmentAttempt.update({
		where: { id: attemptId },
		data: {
			integrityScore: newIntegrityScore,
			proctoringStatus: finalStatus,
			warningCount: session.warningCount,
			faceStatus: state.faceResult?.detected ? state.faceResult.attention || "Detected" : "Missing",
		},
	});

	// 3. Socket.IO Broadcast to Faculty Dashboard
	const dashboardPayload = {
		attemptId,
		studentId: updatedAttempt.studentId,
		studentName: updatedAttempt.studentName,
		assessmentId: updatedAttempt.assessmentId,
		integrityScore: newIntegrityScore,
		warningCount: session.warningCount,
		proctoringStatus: finalStatus,
		currentViolations: violations.map((v) => v.description),
		timestamp: new Date().toISOString(),
	};

	// Broadcast to room
	io?.to(`assessment-proctoring-${updatedAttempt.assessmentId}`).emit(
		"proctor-telemetry",
		dashboardPayload,
	);
	io?.to(`student-proctoring-${attemptId}`).emit("proctor-action", {
		action: action === "pause" ? "pause-exam" : "warning",
		status: finalStatus,
		message: violations.length > 0 ? violations[0].description : "",
	});

	console.log(
		`[LangGraph Proctor] Session ${attemptId} processed. Score: ${newIntegrityScore}, Status: ${finalStatus}`,
	);

	return { statusMessage: `Successfully updated DB & sockets. Status: ${finalStatus}` };
}

// --- CONSTRUCT GRAPH ---
const workflow = new StateGraph(ProctorState)
	.addNode("faceAnalysis", faceAnalysisNode)
	.addNode("objectAnalysis", objectAnalysisNode)
	.addNode("browserAnalysis", browserAnalysisNode)
	.addNode("riskEvaluation", riskEvaluationNode)
	.addNode("persistenceAndNotification", persistenceAndNotificationNode)
	.addEdge("__start__", "faceAnalysis")
	.addEdge("faceAnalysis", "objectAnalysis")
	.addEdge("objectAnalysis", "browserAnalysis")
	.addEdge("browserAnalysis", "riskEvaluation")
	.addEdge("riskEvaluation", "persistenceAndNotification")
	.addEdge("persistenceAndNotification", "__end__");

export const proctorPipeline = workflow.compile();
