import mongoose, { Schema } from "mongoose";

// One document = one generated annexure. The breakup is stored (frozen) so an
// old annexure always re-renders exactly as issued, even if CTC/formula changes later.
const emailLogSchema = new Schema(
  {
    sentAt: { type: Date, default: Date.now },
    sentBy: { type: Schema.Types.ObjectId, ref: "EmployerUser" },
    sentByName: { type: String, default: "" },
    to: { type: String, default: "" },
    cc: [{ type: String }],
    status: { type: String, enum: ["SENT", "PARTIAL", "FAILED"], default: "SENT" },
    error: { type: String, default: "" },
  },
  { _id: true }
);

const annexureSchema = new Schema(
  {
    employee: { type: Schema.Types.ObjectId, ref: "Employee", required: true },
    employeeSnapshot: {
      employeeId: String,
      name: String,
      designation: String,
      department: String,
      officialEmail: String,
      doj: Date,
    },
    sequence: { type: Number, default: 1 },
    refNo: { type: String, default: "" },
    annualCTC: { type: Number, required: true },
    letterDate: { type: Date, required: true },
    effectiveDate: { type: Date },
    remarks: { type: String, default: "" },
    breakdown: { type: Schema.Types.Mixed, required: true }, // { monthly:{}, annual:{} }

    generatedBy: { type: Schema.Types.ObjectId, ref: "EmployerUser" },
    generatedByName: { type: String, default: "" },

    emailStatus: { type: String, enum: ["NOT_SENT", "SENT", "PARTIAL", "FAILED"], default: "NOT_SENT" },
    emailSentCount: { type: Number, default: 0 },
    lastEmailedAt: { type: Date },
    emailLog: [emailLogSchema],
  },
  { timestamps: true }
);

annexureSchema.index({ employee: 1, createdAt: -1 });
annexureSchema.index({ "employeeSnapshot.employeeId": 1 });

export default mongoose.model("Annexure", annexureSchema);