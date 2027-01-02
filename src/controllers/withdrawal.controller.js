import Withdrawal from "../models/Withdrawal.js";
import Wallet from "../models/Wallet.js";
import WalletTransaction from "../models/WalletTransaction.js";
import crypto from "crypto";
import mongoose from "mongoose";
import {
  payoutToBank,
  paystackConfigured,
  transferFee,
  getAvailableBalance,
  paystackTransferCharge,
  getPaystackBanks,
  resolvePaystackAccount,
} from "../services/paystack.service.js";
import {
  CODE_TTL_MS,
  deliverWithdrawalCode,
  deliveryMessage,
  hashCode,
  newCode,
  refreshWithdrawalCode,
} from "../services/withdrawalCode.service.js";
import User from "../models/User.js";
import { createNotification } from "../services/notification.service.js";
import {
  CANCELLABLE_PENDING_FILTER,
  IN_FLIGHT_WITHDRAWAL_FILTER,
  canOrganizerCancel,
  withdrawalDisplayStatus,
} from "../utils/withdrawalStatus.js";

const MIN_WITHDRAWAL = 500; // ₦
const MAX_WITHDRAWAL = 5_000_000; // ₦ sanity ceiling per request
const PAYOUT_RETRY_DELAY_MS = 10 * 60 * 1000;

/* Legacy APPROVED/PAID mapped to today's vocabulary. A manual payout
   (APPROVED with no Paystack reference) is SUCCESS, not PROCESSING. */
function canonicalWithdrawalStatus(withdrawal) {
  return withdrawalDisplayStatus(withdrawal);
}

function isLagosWeekend() {
  const weekday = new Intl.DateTimeFormat("en-US", {
    timeZone: "Africa/Lagos",
    weekday: "short",
  }).format(new Date());
  return weekday === "Sat" || weekday === "Sun";
}

function queuedWithdrawalMessage() {
  if (isLagosWeekend()) {
    return "Your withdrawal is confirmed and queued. Bank processing can take longer over the weekend, and it will retry automatically during the next available processing window. You do not need to submit another request.";
  }
  return "Your withdrawal is confirmed and queued. It will be processed automatically. You do not need to submit another request.";
}

function organizerStatusMessage(withdrawal) {
  const status = canonicalWithdrawalStatus(withdrawal);
  switch (status) {
    case "SUCCESS":
      return "Your withdrawal has been completed and sent to your bank.";
    case "PROCESSING":
      return "Your withdrawal has been sent for processing. You do not need to do anything else.";
    case "FAILED":
      return "We could not complete this withdrawal. The funds have been returned to your wallet.";
    case "REJECTED":
      return "This withdrawal was declined and the funds have been returned to your wallet.";
    case "EXPIRED":
      return "This withdrawal request expired. You can start a new request.";
    case "CANCELLED":
      return withdrawal.cancelRefunded
        ? "You cancelled this withdrawal. The funds are back in your wallet."
        : "You cancelled this withdrawal. No money left your wallet.";
    case "AWAITING_OTP":
      return "Confirm the code sent to your email to continue this withdrawal.";
    case "PENDING":
    default:
      return queuedWithdrawalMessage();
  }
}

function notifyWithdrawal(withdrawal, status, title, message) {
  createNotification({
    recipientId: withdrawal.organizer,
    type: "WITHDRAWAL",
    title,
    message,
    href: "/organizer/withdraw",
    dedupeKey: "withdrawal:" + String(withdrawal._id) + ":" + status,
  }).catch((err) => console.error("WITHDRAWAL NOTIFICATION ERROR:", err.message));
}

function organizerWithdrawalView(withdrawal) {
  return {
    id: String(withdrawal._id),
    status: canonicalWithdrawalStatus(withdrawal),
    amount: withdrawal.amount,
    transferFee: withdrawal.transferFee || 0,
    netAmount: withdrawal.netAmount ?? withdrawal.amount,
    bankName: withdrawal.bankDetails?.bankName || "",
    accountLast4: withdrawal.bankDetails?.accountNumber?.slice(-4) || "",
    createdAt: withdrawal.createdAt,
    approvedAt: withdrawal.approvedAt || null,
    paidAt: withdrawal.paidAt || null,
    cancelledAt: withdrawal.cancelledAt || null,
    canCancel: canOrganizerCancel(withdrawal),
    message: organizerStatusMessage(withdrawal),
  };
}

function queueWithdrawal(withdrawal, category, reason) {
  withdrawal.status = "PENDING";
  withdrawal.approvedAt = undefined;
  withdrawal.failureCode = category || "TRANSIENT";
  // This reason is for internal/admin diagnostics only. It is never returned
  // by the organizer history/status endpoints.
  withdrawal.failureReason = reason || undefined;
  withdrawal.nextAttemptAt = new Date(Date.now() + PAYOUT_RETRY_DELAY_MS);
}

/* =====================================================
   REQUEST WITHDRAWAL — escrow model
   1. Strictly validate amount + bank details
   2. Atomically HOLD the funds (balance can never go
      negative, races can never double-spend)
   3. Create a request for automatic payout
===================================================== */
export const requestWithdrawal = async (req, res) => {
  const userId = req.user.id;

  try {
    /* ── 1. Validate amount: must be a positive integer in range ── */
    const amount = Number(req.body.amount);
    if (!Number.isFinite(amount) || !Number.isInteger(amount)) {
      return res.status(400).json({ message: "Invalid withdrawal amount" });
    }
    if (amount < MIN_WITHDRAWAL) {
      return res
        .status(400)
        .json({ message: `Minimum withdrawal is ₦${MIN_WITHDRAWAL}` });
    }
    if (amount > MAX_WITHDRAWAL) {
      return res.status(400).json({
        message: `Maximum per request is ₦${MAX_WITHDRAWAL.toLocaleString()}`,
      });
    }

    /* Paystack is the only payout path. Never create a held/manual request
       that an administrator would need to approve later. */
    if (!paystackConfigured) {
      return res.status(503).json({
        message: "Withdrawals are temporarily unavailable. Please try again later.",
      });
    }

    /* ── 2. Validate bank details ── */
    const bd = req.body.bankDetails || {};
    const accountNumber = String(bd.accountNumber || "").trim();
    const accountName = String(bd.accountName || "").trim();
    const bankCode = String(bd.bankCode || "").trim();
    const bankName = String(bd.bankName || "").trim();

    if (!/^\d{10}$/.test(accountNumber)) {
      return res
        .status(400)
        .json({ message: "Account number must be exactly 10 digits" });
    }
    if (accountName.length < 3) {
      return res.status(400).json({ message: "Account name is required" });
    }
    if (!bankCode || !bankName) {
      return res.status(400).json({ message: "Please select a bank" });
    }

    /* Verify the destination against Paystack before sending an OTP. This
       avoids holding wallet funds for a mistyped bank code/account pair. */
    let verifiedAccountName = accountName;
    if (paystackConfigured) {
      try {
        const resolved = await resolvePaystackAccount({
          accountNumber,
          bankCode,
        });
        if (!resolved?.account_name) {
          return res.status(400).json({
            message: "We could not verify that bank account. Check the details and try again.",
          });
        }
        verifiedAccountName = String(resolved.account_name).trim();
      } catch (error) {
        console.error("BANK ACCOUNT RESOLUTION ERROR:", error.message);
        return res.status(400).json({
          message: "We could not verify that bank account. Check the details and try again.",
        });
      }
    }

    /* ── 3. One pending request at a time ── */
    // A manually paid legacy withdrawal (APPROVED, no Paystack reference) is
    // finished and must not block a new request forever.
    const pending = await Withdrawal.findOne({
      organizer: userId,
      ...IN_FLIGHT_WITHDRAWAL_FILTER,
    });
    if (pending) {
      return res.status(409).json({
        message:
          "You already have a pending withdrawal. Wait for it to be processed.",
      });
    }

    /* ── 4. Balance sanity check (funds are HELD only after the
           emailed confirmation code is entered — see confirmWithdrawal) ── */
    const wallet = await Wallet.findOne({ organizer: userId });
    if (!wallet || wallet.balance < amount) {
      return res.status(400).json({
        message: `Insufficient wallet balance. Available: ₦${(
          wallet?.balance || 0
        ).toLocaleString()}`,
      });
    }

    /* ── 5. Anti-fraud confirmation: 6-digit code to the ACCOUNT email ── */
    const fee = transferFee(amount);
    const netAmount = amount - fee;

    // invalidate any earlier unconfirmed request
    await Withdrawal.updateMany(
      { organizer: userId, status: "AWAITING_OTP" },
      { status: "EXPIRED" },
    );

    const otp = newCode();
    const withdrawal = await Withdrawal.create({
      organizer: userId,
      amount,
      transferFee: fee,
      netAmount,
      bankDetails: {
        bankName,
        bankCode,
        accountNumber,
        accountName: verifiedAccountName,
      },
      status: "AWAITING_OTP",
      otpHash: hashCode(otp),
      otpExpires: new Date(Date.now() + CODE_TTL_MS),
      otpAttempts: 0,
    });

    notifyWithdrawal(
      withdrawal,
      "AWAITING_OTP",
      "Confirm your withdrawal",
      "A withdrawal request of ₦" + amount.toLocaleString() + " is waiting for your confirmation code.",
    );

    const account = await User.findById(userId).select("email name whatsapp whatsappVerifiedAt");

    // has this bank account been used before? (new destinations get a louder warning)
    const usedBefore = await Withdrawal.findOne({
      organizer: userId,
      _id: { $ne: withdrawal._id },
      status: { $in: ["PENDING", "PROCESSING", "APPROVED", "SUCCESS", "PAID"] },
      "bankDetails.accountNumber": accountNumber,
    });

    /* Code goes to email AND the verified WhatsApp number at once, so an
       email outage can't block payouts (services/withdrawalCode.service) */
    const delivery = await deliverWithdrawalCode({
      user: account,
      code: otp,
      withdrawal,
      usedBefore: Boolean(usedBefore),
    });

    return res.status(201).json({
      requiresOtp: true,
      withdrawalId: withdrawal._id,
      message: deliveryMessage(delivery),
      codeSentTo: { email: delivery.email, whatsapp: delivery.whatsapp },
      whatsappLinked: delivery.whatsappLinked,
      netAmount,
      transferFee: fee,
      otpExpiresAt: withdrawal.otpExpires.toISOString(),
    });
  } catch (err) {
    console.error("WITHDRAWAL REQUEST ERROR:", err);
    return res
      .status(500)
      .json({ message: "Could not process withdrawal request" });
  }
};

/* =====================================================
   RESEND CODE — POST /withdrawals/:withdrawalId/resend-code
   A fresh code on every channel (email + verified WhatsApp)
===================================================== */
export const resendWithdrawalCode = async (req, res) => {
  try {
    const result = await refreshWithdrawalCode({
      organizerId: req.user.id,
      withdrawalId: req.params.withdrawalId,
    });
    if (!result.ok) return res.status(result.status).json({ message: result.message });

    const account = await User.findById(req.user.id).select("email name whatsapp whatsappVerifiedAt");
    const usedBefore = await Withdrawal.exists({
      organizer: req.user.id,
      _id: { $ne: result.withdrawal._id },
      status: { $in: ["PENDING", "PROCESSING", "APPROVED", "SUCCESS", "PAID"] },
      "bankDetails.accountNumber": result.withdrawal.bankDetails?.accountNumber,
    });
    const delivery = await deliverWithdrawalCode({
      user: account,
      code: result.code,
      withdrawal: result.withdrawal,
      usedBefore: Boolean(usedBefore),
    });
    return res.json({
      message: deliveryMessage(delivery),
      codeSentTo: { email: delivery.email, whatsapp: delivery.whatsapp },
      whatsappLinked: delivery.whatsappLinked,
      otpExpiresAt: result.withdrawal.otpExpires.toISOString(),
    });
  } catch (err) {
    console.error("WITHDRAWAL RESEND CODE ERROR:", err);
    return res.status(500).json({ message: "Could not send a new code. Try again." });
  }
};

/* =====================================================
   CONFIRM WITHDRAWAL — verifies the emailed code, THEN
   holds the funds and fires the payout
===================================================== */
export const confirmWithdrawal = async (req, res) => {
  try {
    const userId = req.user.id;
    const { withdrawalId } = req.params;
    const otp = String(req.body.otp || "").trim();

    if (!/^\d{6}$/.test(otp)) {
      return res.status(400).json({ message: "Enter the 6-digit code from your email" });
    }

    const withdrawal = await Withdrawal.findOne({
      _id: withdrawalId,
      organizer: userId,
      status: "AWAITING_OTP",
    }).select("+otpHash +otpExpires +otpAttempts");
    if (!withdrawal) {
      return res.status(404).json({ message: "No withdrawal awaiting confirmation" });
    }

    if (withdrawal.otpExpires < new Date()) {
      withdrawal.status = "EXPIRED";
      await withdrawal.save();
      return res.status(400).json({ message: "Code expired — request the withdrawal again" });
    }

    if (withdrawal.otpAttempts >= 5) {
      withdrawal.status = "EXPIRED";
      await withdrawal.save();
      return res.status(400).json({ message: "Too many wrong attempts — request the withdrawal again" });
    }

    const hash = crypto.createHash("sha256").update(otp).digest("hex");
    if (hash !== withdrawal.otpHash) {
      withdrawal.otpAttempts += 1;
      await withdrawal.save();
      return res.status(400).json({
        message: `Wrong code — ${5 - withdrawal.otpAttempts} attempt${5 - withdrawal.otpAttempts === 1 ? "" : "s"} left`,
      });
    }

    /* ── Code verified: ATOMIC HOLD (races can't double-spend) ── */
    const wallet = await Wallet.findOneAndUpdate(
      { organizer: userId, balance: { $gte: withdrawal.amount } },
      { $inc: { balance: -withdrawal.amount } },
      { new: true },
    );
    if (!wallet) {
      withdrawal.status = "EXPIRED";
      await withdrawal.save();
      return res.status(400).json({ message: "Insufficient balance — the request was cancelled" });
    }

    withdrawal.status = "PENDING";
    withdrawal.otpHash = undefined;
    withdrawal.otpExpires = undefined;
    await withdrawal.save();

    const bd = withdrawal.bankDetails;
    await WalletTransaction.create({
      organizer: userId,
      type: "DEBIT",
      amount: withdrawal.amount,
      reference: `WD-HOLD-${withdrawal._id}`,
      description: `Withdrawal — ₦${withdrawal.netAmount.toLocaleString()} to ${bd.bankName} ····${bd.accountNumber.slice(-4)} (₦${withdrawal.transferFee} bank transfer fee)`,
    });

    /* ── AUTOMATIC PAYOUT ──
       There is no administrator approval step. Once the account OTP is
       confirmed, Paystack is called immediately; a provider balance/API
       issue moves the request to the automatic retry queue. */
    if (paystackConfigured) {
      const payAmount = withdrawal.netAmount ?? withdrawal.amount;
      const needed = payAmount + paystackTransferCharge(payAmount);
      const available = await getAvailableBalance();

      /* A low settled balance is normal while Paystack is settling funds.
         Keep the wallet hold and let the queue retry; do not send provider
         terminology or internal balance information to the organizer. */
      if (available != null && available < needed) {
        withdrawal.failureCode = "PAYSTACK_BALANCE_LOW";
        withdrawal.failureReason = "Settled payout capacity is below this request.";
        withdrawal.nextAttemptAt = new Date(Date.now() + PAYOUT_RETRY_DELAY_MS);
        await withdrawal.save();
        notifyWithdrawal(
          withdrawal,
          "PENDING",
          "Withdrawal queued",
          queuedWithdrawalMessage(),
        );
        return res.json({
          message: queuedWithdrawalMessage(),
          status: "PENDING",
        });
      }

      const claim = await Withdrawal.updateOne(
        { _id: withdrawal._id, ...CANCELLABLE_PENDING_FILTER },
        { $set: { lastAttemptAt: new Date() } },
      );
      if (!claim.modifiedCount) {
        // Cancelled by the organizer a moment ago: no payout.
        return res.status(409).json({ message: "This withdrawal was cancelled. The funds are back in your wallet.", status: "CANCELLED" });
      }

      try {
        const payout = await payoutToBank({
          amount: payAmount,
          bankDetails: bd,
          reason: `Tictify payout — ${bd.accountName}`,
          reference: `wd_${withdrawal._id}`,
          recipientCode: withdrawal.paystackRecipientCode,
        });

        // Live Paystack transfers are asynchronous; the webhook confirms SUCCESS.
        withdrawal.status = "PROCESSING";
        withdrawal.paystackReference = payout.reference;
        withdrawal.paystackTransferCode = payout.transferCode;
        withdrawal.paystackTransferStatus = payout.status;
        withdrawal.paystackRecipientCode = payout.recipientCode;
        withdrawal.approvedAt = new Date();
        withdrawal.lastAttemptAt = new Date();
        withdrawal.failureCode = undefined;
        withdrawal.failureReason = undefined;
        withdrawal.nextAttemptAt = undefined;
        await withdrawal.save();
        notifyWithdrawal(
          withdrawal,
          "PROCESSING",
          "Withdrawal processing",
          "Your withdrawal of ₦" + withdrawal.netAmount.toLocaleString() + " has been sent for processing.",
        );

        return res.json({
          message: `Confirmed! ₦${withdrawal.netAmount.toLocaleString()} has been sent for processing. You do not need to do anything else.`,
          status: "PROCESSING",
        });
      } catch (paystackErr) {
        /* Payout couldn't start (usually the T+1 settlement gap) —
           funds stay held and the payout queue retries automatically
           every few minutes until the balance covers it. */
        console.error("AUTO PAYOUT FAILED:", paystackErr.message);
        queueWithdrawal(
          withdrawal,
          paystackErr.category || "TRANSIENT",
          paystackErr.message,
        );
        withdrawal.lastAttemptAt = new Date();
        await withdrawal.save();
        notifyWithdrawal(
          withdrawal,
          "PENDING",
          "Withdrawal queued",
          queuedWithdrawalMessage(),
        );
      }

      return res.json({
        message: queuedWithdrawalMessage(),
        status: "PENDING",
      });
    }

    /* Configuration cannot normally disappear between request and confirm,
       but fail closed if it does rather than leaving a manual payout behind. */
    withdrawal.status = "EXPIRED";
    await withdrawal.save();
    return res.status(503).json({
      message: "Withdrawals are temporarily unavailable. Please try again later.",
    });
  } catch (err) {
    console.error("CONFIRM WITHDRAWAL ERROR:", err);
    return res.status(500).json({ message: "Confirmation failed" });
  }
};

/* =====================================================
   CANCEL — POST /withdrawals/:withdrawalId/cancel
   The organizer's own cancel, for a request still waiting for its code,
   or confirmed and queued but never sent to Paystack. Both transitions
   are atomic claims on the current state, so a cancel can never race the
   confirm step or the payout queue into paying AND refunding.
===================================================== */
export const cancelWithdrawal = async (req, res) => {
  const userId = req.user.id;
  const { withdrawalId } = req.params;
  if (!mongoose.isValidObjectId(withdrawalId)) {
    return res.status(404).json({ message: "Withdrawal not found" });
  }
  let session;
  try {
    const now = new Date();

    // 1. Still waiting for the code: nothing was held, just close it.
    const unconfirmed = await Withdrawal.findOneAndUpdate(
      { _id: withdrawalId, organizer: userId, status: "AWAITING_OTP" },
      { $set: { status: "CANCELLED", cancelledAt: now }, $unset: { otpHash: 1, otpExpires: 1 } },
      { new: true },
    );
    if (unconfirmed) {
      notifyWithdrawal(unconfirmed, "CANCELLED", "Withdrawal cancelled", "You cancelled your withdrawal request. No money left your wallet.");
      return res.json({
        message: "Withdrawal cancelled. No money left your wallet.",
        withdrawal: organizerWithdrawalView(unconfirmed.toObject()),
      });
    }

    // 2. Confirmed and queued, never sent to Paystack: return the held funds.
    session = await mongoose.startSession();
    let queued = null;
    await session.withTransaction(async () => {
      queued = await Withdrawal.findOneAndUpdate(
        { _id: withdrawalId, organizer: userId, ...CANCELLABLE_PENDING_FILTER },
        { $set: { status: "CANCELLED", cancelledAt: now, cancelRefunded: true, failureCode: "ORGANIZER_CANCELLED", nextAttemptAt: null } },
        { new: true, session },
      );
      if (!queued) return;
      await Wallet.findOneAndUpdate(
        { organizer: queued.organizer },
        { $inc: { balance: queued.amount } },
        { upsert: true, new: true, setDefaultsOnInsert: true, session },
      );
      await WalletTransaction.create([{
        organizer: queued.organizer,
        type: "CREDIT",
        amount: queued.amount,
        reference: `WD-CANCEL-REFUND-${queued._id}`,
        description: "Withdrawal cancelled by you — held funds returned to wallet",
      }], { session });
    });
    await session.endSession();
    session = null;

    if (queued) {
      notifyWithdrawal(queued, "CANCELLED", "Withdrawal cancelled", "You cancelled your withdrawal of ₦" + queued.amount.toLocaleString() + ". The funds are back in your wallet.");
      return res.json({
        message: `Withdrawal cancelled. ₦${queued.amount.toLocaleString()} is back in your wallet.`,
        withdrawal: organizerWithdrawalView(queued.toObject()),
      });
    }

    // 3. Nothing to cancel: say why.
    const existing = await Withdrawal.findOne({ _id: withdrawalId, organizer: userId }).lean();
    if (!existing) return res.status(404).json({ message: "Withdrawal not found" });
    const status = withdrawalDisplayStatus(existing);
    const why = ["PENDING", "PROCESSING"].includes(status)
      ? "This withdrawal has already been sent to the bank for processing, so it can't be cancelled. If it fails, the funds return to your wallet automatically."
      : status === "CANCELLED"
        ? "This withdrawal is already cancelled."
        : "This withdrawal is already finished, so it can't be cancelled.";
    return res.status(409).json({ message: why, withdrawal: organizerWithdrawalView(existing) });
  } catch (err) {
    if (session) await session.endSession().catch(() => {});
    console.error("CANCEL WITHDRAWAL ERROR:", err);
    return res.status(500).json({ message: "Could not cancel the withdrawal. Try again." });
  }
};

/* ================= ORGANIZER: WITHDRAWAL HISTORY ================= */
export const getAllWithdrawals = async (req, res) => {
  try {
    const withdrawals = await Withdrawal.find({ organizer: req.user.id })
      .sort({ createdAt: -1 })
      .lean();
    res.json(withdrawals.map(organizerWithdrawalView));
  } catch (error) {
    console.error("FETCH WITHDRAWALS ERROR:", error);
    res.status(500).json({ message: "Could not load withdrawal history." });
  }
};

/* ================= ORGANIZER: BANK OPTIONS ================= */
export const getWithdrawalBanks = async (req, res) => {
  try {
    const banks = await getPaystackBanks();
    return res.json({ banks });
  } catch (error) {
    console.error("WITHDRAWAL BANK LIST ERROR:", error);
    return res.status(503).json({ message: "Bank list is temporarily unavailable" });
  }
};

/* ================= ORGANIZER: SAFE STATUS =================
   This is the source of truth used by the organizer UI after confirmation.
   It intentionally returns no Paystack reference, raw provider error, or
   complete bank account details. */
export const getWithdrawalStatus = async (req, res) => {
  try {
    const withdrawal = await Withdrawal.findOne({
      _id: req.params.withdrawalId,
      organizer: req.user.id,
    }).lean();

    if (!withdrawal) {
      return res.status(404).json({ message: "Withdrawal not found" });
    }

    return res.json(organizerWithdrawalView(withdrawal));
  } catch (error) {
    console.error("WITHDRAWAL STATUS ERROR:", error);
    return res.status(500).json({ message: "Could not load withdrawal status" });
  }
};
