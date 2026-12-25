const { onRequest } = require("firebase-functions/v2/https");
const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

initializeApp();

const STUDY_LEVEL_MAP = {
  "تحضيري": "prep",
  "السنة الأولى": "y1",
  "السنة الثانية": "y2",
  "السنة الثالثة": "y3",
  "السنة الرابعة": "y4",
  "السنة الخامسة": "y5"
};

function sanitizePart(val) {
  const raw = String(val || "0").trim();
  if (STUDY_LEVEL_MAP[raw]) return STUDY_LEVEL_MAP[raw];
  return raw.replace(/[^A-Za-z0-9_-]/g, "_") || "0";
}

function normalizePin(val) {
  const digits = String(val || "").trim().replace(/\D/g, "");
  if (!digits) return "";
  const n = parseInt(digits, 10);
  return Number.isFinite(n) && n >= 1 ? String(n) : "";
}

function parsePositiveInt(val) {
  const n = parseInt(String(val || "").trim(), 10);
  return Number.isFinite(n) && n >= 1 ? n : 0;
}

exports.purgeParentAccountOnForgotEmail = onRequest(
  { region: "us-central1", cors: true },
  async (req, res) => {
    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }

    if (req.method !== "POST") {
      res.status(405).json({ ok: false, message: "Method not allowed." });
      return;
    }

    const body = req.body && req.body.data ? req.body.data : (req.body || {});
    const mode = String(body.mode || "").trim();
    const auth = getAuth();
    const db = getFirestore();

    try {
      if (mode === "forgot_email_delete") {
        const schoolNum = String(body.schoolNum || "").trim();
        const teacherPin = normalizePin(body.teacherPin);
        const studyLevel = String(body.studyLevel || "تحضيري").trim();
        const studentNumber = parsePositiveInt(body.studentNumber);
        const securityQuestion = String(body.securityQuestion || "").trim();
        const securityAnswerHash = String(body.securityAnswerHash || "").trim().toLowerCase();

        if (!schoolNum || !teacherPin || !studentNumber || !securityQuestion || !securityAnswerHash) {
          res.status(400).json({ ok: false, message: "بيانات التحقق أو سؤال الأمان ناقصة." });
          return;
        }

        const cardsSnap = await db
          .collection("parent_cards")
          .where("schoolNum", "==", schoolNum)
          .where("teacherPin", "==", teacherPin)
          .where("studentNumber", "==", studentNumber)
          .get();

        let matchedDoc = null;
        for (const docSnap of cardsSnap.docs) {
          const data = docSnap.data() || {};
          const docLevel = String(data.studyLevel || data.classNum || "تحضيري").trim();
          const docQ = String(data.securityQuestion || "").trim();
          const docHash = String(data.securityAnswerHash || "").trim().toLowerCase();

          if (docLevel === studyLevel && docQ === securityQuestion && docHash && docHash === securityAnswerHash) {
            matchedDoc = docSnap;
            break;
          }
        }

        if (!matchedDoc) {
          res.status(403).json({
            ok: false,
            message: "تعذر التحقق من بيانات التلميذ أو إجابة سؤال الأمان."
          });
          return;
        }

        const matchedData = matchedDoc.data() || {};
        const uid = String(matchedData.parentUid || "").trim();
        const slotId = `${sanitizePart(schoolNum)}_${sanitizePart(teacherPin)}_${sanitizePart(studyLevel)}_${studentNumber}`;

        await db.collection("reserved_student_numbers").doc(slotId).set(
          {
            schoolNum,
            teacherPin,
            studyLevel,
            studentNumber,
            releasedByUid: uid || "forgot_email_flow",
            reason: "forgot_email_delete",
            createdAt: FieldValue.serverTimestamp()
          },
          { merge: true }
        );

        await db.collection("public_cards").doc(slotId).delete().catch(() => {});

        if (uid) {
          const userCardsSnap = await db.collection("parent_cards").where("parentUid", "==", uid).get();
          const batch = db.batch();
          userCardsSnap.forEach((d) => batch.delete(d.ref));
          batch.delete(db.collection("parent_users").doc(uid));
          await batch.commit();

          await auth.deleteUser(uid).catch((err) => {
            if (err.code !== "auth/user-not-found") throw err;
          });
        } else {
          await matchedDoc.ref.delete();
        }

        res.status(200).json({
          ok: true,
          reservedStudentNumber: studentNumber,
          message: "تم التحقق وحذف الحساب القديم وحجز رقم التلميذ بنجاح."
        });
        return;
      }

      const email = String(body.email || "").trim().toLowerCase();
      if (!email || !email.includes("@")) {
        res.status(400).json({ ok: false, message: "يرجى إدخال بريد إلكتروني صحيح." });
        return;
      }

      const userRecord = await auth.getUserByEmail(email);
      const uid = userRecord.uid;

      const userCardsSnap = await db.collection("parent_cards").where("parentUid", "==", uid).get();
      const batch = db.batch();
      userCardsSnap.forEach((d) => batch.delete(d.ref));
      batch.delete(db.collection("parent_users").doc(uid));
      await batch.commit();

      await auth.deleteUser(uid);

      res.status(200).json({ ok: true, deletedUid: uid, message: "تم حذف الحساب بنجاح." });
    } catch (error) {
      if (error && error.code === "auth/user-not-found") {
        res.status(200).json({ ok: true, alreadyDeleted: true, message: "لا يوجد حساب مسجل بهذا البريد." });
        return;
      }
      res.status(500).json({ ok: false, message: error?.message || "تعذر إتمام العملية على الخادم." });
    }
  }
);
