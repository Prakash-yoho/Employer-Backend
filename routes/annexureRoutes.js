import express from "express";
import {
  listEmployees, getHistory, generateAnnexure, getAnnexurePdf, sendAnnexure,
} from "../controllers/annexureController.js";
import { authenticate, authorize } from "../middleware/authMiddleware.js";

const router = express.Router();
const hrOnly = [authenticate, authorize(["EMPLOYER_ADMIN", "EMPLOYER_HR"])];

router.get("/employees", ...hrOnly, listEmployees);
router.get("/employee/:employeeId", ...hrOnly, getHistory);
router.post("/", ...hrOnly, generateAnnexure);
router.get("/:id/pdf", ...hrOnly, getAnnexurePdf);
router.post("/:id/send", ...hrOnly, sendAnnexure);

export default router;