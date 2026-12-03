const INITIAL_POLL_DELAY_MS = 5000; // 5s grace delay before first check_status poll
const POLL_INTERVAL_MS = 3500; // 3.5s cadence thereafter
const MAX_POLL_ATTEMPTS = 26; // ~95 seconds total
const MAX_AUTO_RETRIES_1037 = 2; // up to 2 automatic retries (3 total attempts)
const RETRY_COOLDOWN_SEC = 6;
const MOBILE_MIN_DECKS = 1;
const MOBILE_MAX_DECKS = 4;
const DESKTOP_SET_SIZE = 3;
const DESKTOP_MIN_SETS = 1;
const DESKTOP_MAX_SETS = 4; // up to 12 decks (4 rows of 3)

function generateUuid() {
  if (typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

const state = {
  environment: "mock",
  simulatorEnabled: false,
  statusCheckEnabled: false,
  user: null,
  authMode: "login",
  isAdminView: false,
  adminActiveTab: "users",
  adminTxPage: 1,
  adminTxPageSize: 15,
  adminTxTotalPages: 1,
  resetPwUserId: null,
  maskPhones: true,
  page: 1,
  pageSize: 10,
  totalPages: 1,
  mobileDeckCount: 1,
  desktopSetCount: 1
};

const cardControllers = [];

// Views & header elements
const authView = document.getElementById("authView");
const consoleView = document.getElementById("consoleView");
const authEnvBadge = document.getElementById("authEnvBadge");
const envBadge = document.getElementById("envBadge");
const promptGrid = document.getElementById("promptGrid");
const promptsSectionHint = document.getElementById("promptsSectionHint");
const mobileDeckMinusBtn = document.getElementById("mobileDeckMinusBtn");
const mobileDeckPlusBtn = document.getElementById("mobileDeckPlusBtn");
const mobileDeckCountLabel = document.getElementById("mobileDeckCountLabel");
const desktopDeckCountLabel = document.getElementById("desktopDeckCountLabel");
const desktopRemoveSetBtn = document.getElementById("desktopRemoveSetBtn");
const desktopAddSetBtn = document.getElementById("desktopAddSetBtn");
const mobileViewportQuery = window.matchMedia("(max-width: 960px)");

// Auth form elements
const tabSignIn = document.getElementById("tabSignIn");
const tabRegister = document.getElementById("tabRegister");
const registerFields = document.getElementById("registerFields");
const authForm = document.getElementById("authForm");
const authFullName = document.getElementById("authFullName");
const authBusinessName = document.getElementById("authBusinessName");
const authEmail = document.getElementById("authEmail");
const authPassword = document.getElementById("authPassword");
const authErrorBox = document.getElementById("authErrorBox");
const authTotpField = document.getElementById("authTotpField");
const authTotpCode = document.getElementById("authTotpCode");
const authSubmitBtn = document.getElementById("authSubmitBtn");

// Header profile controls
const adminToggleBtn = document.getElementById("adminToggleBtn");
const consoleMain = document.getElementById("consoleMain");
const adminView = document.getElementById("adminView");
const profileBtn = document.getElementById("profileBtn");
const profileInitials = document.getElementById("profileInitials");
const profileDisplayName = document.getElementById("profileDisplayName");
const profileDisplaySub = document.getElementById("profileDisplaySub");
const logoutBtn = document.getElementById("logoutBtn");

// Admin Panel elements
const adminRefreshAllBtn = document.getElementById("adminRefreshAllBtn");
const adminStatCollected = document.getElementById("adminStatCollected");
const adminStatToday = document.getElementById("adminStatToday");
const adminStatUsers = document.getElementById("adminStatUsers");
const adminStatTxBreakdown = document.getElementById("adminStatTxBreakdown");
const adminTabUsers = document.getElementById("adminTabUsers");
const adminTabTx = document.getElementById("adminTabTx");
const adminTabShift = document.getElementById("adminTabShift");
const adminTabCallbacks = document.getElementById("adminTabCallbacks");
const adminTabAudit = document.getElementById("adminTabAudit");
const adminPaneUsers = document.getElementById("adminPaneUsers");
const adminPaneTx = document.getElementById("adminPaneTx");
const adminPaneShift = document.getElementById("adminPaneShift");
const adminPaneCallbacks = document.getElementById("adminPaneCallbacks");
const adminPaneAudit = document.getElementById("adminPaneAudit");
const adminUserSearch = document.getElementById("adminUserSearch");
const adminToggleAddUserBtn = document.getElementById("adminToggleAddUserBtn");
const adminAddUserForm = document.getElementById("adminAddUserForm");
const adminCancelAddUserBtn = document.getElementById("adminCancelAddUserBtn");
const adminNewFullName = document.getElementById("adminNewFullName");
const adminNewBusiness = document.getElementById("adminNewBusiness");
const adminNewEmail = document.getElementById("adminNewEmail");
const adminNewPassword = document.getElementById("adminNewPassword");
const adminNewRole = document.getElementById("adminNewRole");
const adminAddUserStatus = document.getElementById("adminAddUserStatus");
const adminUsersActionStatus = document.getElementById("adminUsersActionStatus");
const adminUsersBody = document.getElementById("adminUsersBody");

const adminTxUserFilter = document.getElementById("adminTxUserFilter");
const adminTxStatusFilter = document.getElementById("adminTxStatusFilter");
const adminTxSearch = document.getElementById("adminTxSearch");
const adminTxRefreshBtn = document.getElementById("adminTxRefreshBtn");
const adminTxExportBtn = document.getElementById("adminTxExportBtn");
const adminTxBody = document.getElementById("adminTxBody");
const adminTxPrevBtn = document.getElementById("adminTxPrevBtn");
const adminTxPageInfo = document.getElementById("adminTxPageInfo");
const adminTxNextBtn = document.getElementById("adminTxNextBtn");
const adminTxDatePresets = document.getElementById("adminTxDatePresets");
const adminTxFromDate = document.getElementById("adminTxFromDate");
const adminTxToDate = document.getElementById("adminTxToDate");

const shiftDatePresets = document.getElementById("shiftDatePresets");
const shiftFromDate = document.getElementById("shiftFromDate");
const shiftToDate = document.getElementById("shiftToDate");
const shiftRefreshBtn = document.getElementById("shiftRefreshBtn");
const shiftTotalCollected = document.getElementById("shiftTotalCollected");
const shiftTotalSuccess = document.getElementById("shiftTotalSuccess");
const shiftTotalTx = document.getElementById("shiftTotalTx");
const adminShiftBody = document.getElementById("adminShiftBody");

const adminCallbacksRefreshBtn = document.getElementById("adminCallbacksRefreshBtn");
const adminCallbacksBody = document.getElementById("adminCallbacksBody");
const adminAuditRefreshBtn = document.getElementById("adminAuditRefreshBtn");
const adminAuditBody = document.getElementById("adminAuditBody");

const resetPasswordModal = document.getElementById("resetPasswordModal");
const resetPwTargetSub = document.getElementById("resetPwTargetSub");
const closeResetPwModalBtn = document.getElementById("closeResetPwModalBtn");
const cancelResetPwBtn = document.getElementById("cancelResetPwBtn");
const adminResetPwForm = document.getElementById("adminResetPwForm");
const adminResetPwInput = document.getElementById("adminResetPwInput");
const adminResetPwStatus = document.getElementById("adminResetPwStatus");

// Profile modal elements
const profileModal = document.getElementById("profileModal");
const closeProfileModalBtn = document.getElementById("closeProfileModalBtn");
const profileEmailSub = document.getElementById("profileEmailSub");
const profileStatCollected = document.getElementById("profileStatCollected");
const profileStatSuccess = document.getElementById("profileStatSuccess");
const profileStatRole = document.getElementById("profileStatRole");
const profileStatJoined = document.getElementById("profileStatJoined");

const profileDetailsForm = document.getElementById("profileDetailsForm");
const profFullName = document.getElementById("profFullName");
const profBusinessName = document.getElementById("profBusinessName");
const profPhone = document.getElementById("profPhone");
const profLabel1 = document.getElementById("profLabel1");
const profLabel2 = document.getElementById("profLabel2");
const profLabel3 = document.getElementById("profLabel3");
const profileDetailsStatus = document.getElementById("profileDetailsStatus");

const gatewayKeyForm = document.getElementById("gatewayKeyForm");
const gatewayKeyStatusPill = document.getElementById("gatewayKeyStatusPill");
const profGatewayKey = document.getElementById("profGatewayKey");
const gatewayKeyStatus = document.getElementById("gatewayKeyStatus");
const clearGatewayKeyBtn = document.getElementById("clearGatewayKeyBtn");

const passwordForm = document.getElementById("passwordForm");
const profCurrentPassword = document.getElementById("profCurrentPassword");
const profNewPassword = document.getElementById("profNewPassword");
const passwordStatus = document.getElementById("passwordStatus");

const totpStatusPill = document.getElementById("totpStatusPill");
const totpEnableBox = document.getElementById("totpEnableBox");
const totpSetupBtn = document.getElementById("totpSetupBtn");
const totpSetupArea = document.getElementById("totpSetupArea");
const totpSecretCode = document.getElementById("totpSecretCode");
const totpUriCopyBtn = document.getElementById("totpUriCopyBtn");
const totpVerifyForm = document.getElementById("totpVerifyForm");
const totpVerifyCode = document.getElementById("totpVerifyCode");
const totpDisableBox = document.getElementById("totpDisableBox");
const totpDisableForm = document.getElementById("totpDisableForm");
const totpDisablePassword = document.getElementById("totpDisablePassword");
const totpDisableCode = document.getElementById("totpDisableCode");
const totpStatusBanner = document.getElementById("totpStatusBanner");

const refreshSessionsBtn = document.getElementById("refreshSessionsBtn");
const activeSessionsList = document.getElementById("activeSessionsList");
const sessionsStatusBanner = document.getElementById("sessionsStatusBanner");

const receiptModal = document.getElementById("receiptModal");
const closeReceiptModalBtn = document.getElementById("closeReceiptModalBtn");
const receiptAmount = document.getElementById("receiptAmount");
const receiptCode = document.getElementById("receiptCode");
const receiptPhone = document.getElementById("receiptPhone");
const receiptRef = document.getElementById("receiptRef");
const receiptSlot = document.getElementById("receiptSlot");
const receiptMerchant = document.getElementById("receiptMerchant");
const receiptDate = document.getElementById("receiptDate");
const copyReceiptBtn = document.getElementById("copyReceiptBtn");
const printReceiptBtn = document.getElementById("printReceiptBtn");
const receiptCopyStatus = document.getElementById("receiptCopyStatus");

// Transaction table elements
const searchInput = document.getElementById("searchInput");
const statusFilter = document.getElementById("statusFilter");
const txDatePresets = document.getElementById("txDatePresets");
const txFromDate = document.getElementById("txFromDate");
const txToDate = document.getElementById("txToDate");
const refreshBtn = document.getElementById("refreshBtn");
const exportCsvBtn = document.getElementById("exportCsvBtn");
const maskToggleBtn = document.getElementById("maskToggleBtn");
const txTableBody = document.getElementById("txTableBody");
const actionsColHeader = document.getElementById("actionsColHeader");
const prevPageBtn = document.getElementById("prevPageBtn");
const nextPageBtn = document.getElementById("nextPageBtn");
const pageInfo = document.getElementById("pageInfo");

const metricCollected = document.getElementById("metricCollected");
const metricSuccess = document.getElementById("metricSuccess");
const metricPending = document.getElementById("metricPending");
const metricFailed = document.getElementById("metricFailed");

function normalizePhone(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  let normalized = digits;
  if (digits.startsWith("0") && digits.length === 10) {
    normalized = "254" + digits.slice(1);
  } else if ((digits.startsWith("7") || digits.startsWith("1")) && digits.length === 9) {
    normalized = "254" + digits;
  }
  return /^254[17]\d{8}$/.test(normalized) ? normalized : null;
}

function maskPhone(phone) {
  const s = String(phone || "");
  if (s.length < 9) return s;
  return `${s.slice(0, 6)}***${s.slice(-3)}`;
}

function formatTime(iso) {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleString(undefined, {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
}

function formatDateOnly(iso) {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit"
  });
}

function getInitials(name, email) {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  if (parts.length === 1) {
    return parts[0].slice(0, 2).toUpperCase();
  }
  return String(email || "U").slice(0, 1).toUpperCase();
}

function statusPillClass(status) {
  switch (status) {
    case "SUCCESS":
      return "state-success";
    case "PENDING":
      return "state-pending";
    case "CANCELLED":
      return "state-cancelled";
    case "TIMED_OUT":
      return "state-timed_out";
    case "FAILED":
      return "state-failed";
    default:
      return "state-ready";
  }
}

function statusLabel(status) {
  switch (status) {
    case "SUCCESS":
      return "Paid";
    case "PENDING":
      return "Waiting PIN";
    case "CANCELLED":
      return "Cancelled";
    case "TIMED_OUT":
      return "Timed Out";
    case "FAILED":
      return "Failed";
    default:
      return "Ready";
  }
}

function stopAllCardTimers() {
  for (const ctrl of cardControllers) {
    ctrl.resetCard();
  }
}

function showInlineStatus(el, kind, message) {
  el.textContent = message;
  el.className = `status-banner status-${kind}`;
}

function hideInlineStatus(el) {
  el.textContent = "";
  el.className = "status-banner hidden";
}

function setAuthMode(mode) {
  state.authMode = mode;
  hideInlineStatus(authErrorBox);

  const isRegister = mode === "register";
  tabSignIn.classList.toggle("active", !isRegister);
  tabSignIn.setAttribute("aria-selected", String(!isRegister));
  tabRegister.classList.toggle("active", isRegister);
  tabRegister.setAttribute("aria-selected", String(isRegister));

  registerFields.classList.toggle("hidden", !isRegister);
  authFullName.required = isRegister;
  authPassword.setAttribute("autocomplete", isRegister ? "new-password" : "current-password");
  authSubmitBtn.textContent = isRegister ? "Create Profile & Sign In" : "Sign In";
}

function applyUserToUI(user, stats = null) {
  state.user = user;
  if (!user) {
    stopAllCardTimers();
    closeProfileModal();
    closeResetPwModal();
    closeReceiptModal();
    setAdminViewVisible(false, { updateHistory: false });
    if (authTotpField) authTotpField.classList.add("hidden");
    if (authTotpCode) authTotpCode.value = "";
    adminToggleBtn.classList.add("hidden");
    consoleView.classList.add("hidden");
    authView.classList.remove("hidden");
    return;
  }

  authView.classList.add("hidden");
  consoleView.classList.remove("hidden");

  if (user.role === "admin") {
    adminToggleBtn.classList.remove("hidden");
  } else {
    adminToggleBtn.classList.add("hidden");
    setAdminViewVisible(false, { updateHistory: false });
    if (isAdminPath() && window.history?.replaceState) {
      window.history.replaceState({ view: "console" }, "", "/");
    }
  }

  profileInitials.textContent = getInitials(user.full_name, user.email);
  profileDisplayName.textContent = user.full_name;
  profileDisplaySub.textContent = user.business_name || user.email;

  const labels = Array.isArray(user.prompt_labels) ? user.prompt_labels : [];
  for (const ctrl of cardControllers) {
    const label = labels[ctrl.index] || `Prompt ${ctrl.index + 1}`;
    ctrl.setSlotLabel(label);
  }

  // Populate modal fields
  profileEmailSub.textContent = user.email;
  profileStatRole.textContent = user.role || "user";
  profileStatJoined.textContent = formatDateOnly(user.created_at);
  if (stats) {
    profileStatCollected.textContent = `KES ${Number(stats.total_collected || 0).toLocaleString()}`;
    profileStatSuccess.textContent = Number(stats.success_count || 0).toLocaleString();
  }

  profFullName.value = user.full_name || "";
  profBusinessName.value = user.business_name || "";
  profPhone.value = user.phone_number || "";
  profLabel1.value = labels[0] || "Prompt 1";
  profLabel2.value = labels[1] || "Prompt 2";
  profLabel3.value = labels[2] || "Prompt 3";

  if (user.has_custom_api_key) {
    gatewayKeyStatusPill.className = "state-pill state-success";
    gatewayKeyStatusPill.textContent = `Custom Key Active (••••${user.gateway_key_last4 || "****"})`;
  } else {
    gatewayKeyStatusPill.className = "state-pill state-ready";
    gatewayKeyStatusPill.textContent = "Shared Platform Key";
  }

  if (totpStatusPill && totpEnableBox && totpDisableBox) {
    if (user.totp_enabled) {
      totpStatusPill.className = "state-pill state-success";
      totpStatusPill.textContent = "Enabled";
      totpEnableBox.classList.add("hidden");
      totpDisableBox.classList.remove("hidden");
    } else {
      totpStatusPill.className = "state-pill state-ready";
      totpStatusPill.textContent = "Disabled";
      totpEnableBox.classList.remove("hidden");
      totpDisableBox.classList.add("hidden");
    }
  }
}

function handleUnauthorized() {
  applyUserToUI(null);
  showInlineStatus(authErrorBox, "error", "Session ended. Please sign in again.");
}

async function apiFetch(url, options = {}) {
  const res = await fetch(url, options);
  if (res.status === 401 && !String(url).startsWith("/api/auth/login")) {
    handleUnauthorized();
  }
  return res;
}

function openProfileModal() {
  if (!state.user) return;
  hideInlineStatus(profileDetailsStatus);
  hideInlineStatus(gatewayKeyStatus);
  hideInlineStatus(passwordStatus);
  hideInlineStatus(totpStatusBanner);
  hideInlineStatus(sessionsStatusBanner);
  if (totpSetupArea) totpSetupArea.classList.add("hidden");
  profGatewayKey.value = "";
  profCurrentPassword.value = "";
  profNewPassword.value = "";
  if (totpVerifyCode) totpVerifyCode.value = "";
  if (totpDisablePassword) totpDisablePassword.value = "";
  if (totpDisableCode) totpDisableCode.value = "";
  profileModal.classList.remove("hidden");

  loadUserSessions();
  apiFetch("/api/auth/me")
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      if (data?.user) applyUserToUI(data.user, data.stats);
    })
    .catch(() => { });
}

function closeProfileModal() {
  profileModal.classList.add("hidden");
}

let activeReceiptData = null;

function openReceiptModal(tx) {
  if (!tx || !receiptModal) return;
  activeReceiptData = tx;
  hideInlineStatus(receiptCopyStatus);
  receiptAmount.textContent = `KES ${Number(tx.amount || 0).toLocaleString()}`;
  receiptCode.textContent = tx.mpesa_receipt_number || "Pending receipt";
  receiptPhone.textContent = state.maskPhones ? maskPhone(tx.phone_number) : tx.phone_number || "-";
  receiptRef.textContent = tx.reference || "-";
  receiptSlot.textContent = tx.slot_label || "-";
  receiptMerchant.textContent = state.user?.business_name || state.user?.full_name || "STK Console";
  receiptDate.textContent = formatTime(tx.updated_at || tx.created_at);
  receiptModal.classList.remove("hidden");
}

function closeReceiptModal() {
  activeReceiptData = null;
  if (receiptModal) receiptModal.classList.add("hidden");
}

async function simulateOutcome(txId, outcome) {
  const res = await apiFetch(`/api/payments/${encodeURIComponent(txId)}/simulate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ outcome })
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "Simulation failed");
  }
  return res.json();
}

async function checkTransactionStatus(txId) {
  const res = await apiFetch(`/api/payments/${encodeURIComponent(txId)}/check-status`, {
    method: "POST"
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "Status check failed");
  }
  return res.json();
}

function setupPromptCard(cardEl) {
  const index = Number(cardEl.dataset.slotIndex || 0);
  const slotTitleEl = cardEl.querySelector('[data-role="slotTitle"]');
  const form = cardEl.querySelector('[data-role="form"]');
  const phoneInput = form.elements.phone;
  const amountInput = form.elements.amount;
  const refInput = form.elements.reference;
  const phoneHint = cardEl.querySelector('[data-role="phoneHint"]');
  const submitBtn = cardEl.querySelector('[data-role="submitBtn"]');
  const resetBtn = cardEl.querySelector('[data-role="resetBtn"]');
  const pill = cardEl.querySelector('[data-role="pill"]');
  const banner = cardEl.querySelector('[data-role="statusBanner"]');

  let slotLabel = cardEl.dataset.slot || `Prompt ${index + 1}`;
  let pollTimer = null;
  let elapsedTimer = null;
  let retryCountdownTimer = null;
  let sseSource = null;
  let activeTxId = null;
  let currentAttemptGroupId = null;
  let currentAttemptNumber = 1;
  let lastPhone = "";
  let lastAmount = 0;
  let lastReference = "";
  let autoRetryStopped = false;

  function stopTimers() {
    if (sseSource) {
      try {
        sseSource.close();
      } catch {
        // Ignore close error
      }
      sseSource = null;
    }
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (elapsedTimer) {
      clearInterval(elapsedTimer);
      elapsedTimer = null;
    }
    if (retryCountdownTimer) {
      clearInterval(retryCountdownTimer);
      retryCountdownTimer = null;
    }
  }

  function setSlotLabel(label) {
    slotLabel = String(label || "").trim() || `Prompt ${index + 1}`;
    cardEl.dataset.slot = slotLabel;
    if (slotTitleEl) {
      slotTitleEl.textContent = slotLabel;
    }
  }

  function setPill(status, labelOverride) {
    pill.className = `state-pill ${statusPillClass(status)}`;
    pill.textContent = labelOverride || statusLabel(status);
  }

  function isTimeout1037(tx) {
    return (
      tx &&
      tx.status === "TIMED_OUT" &&
      (String(tx.result_code || "") === "1037" || /1037/.test(tx.result_desc || ""))
    );
  }

  function renderBanner(kind, mainText, metaText = "", simTxId = null, actionButtons = []) {
    banner.textContent = "";
    banner.className = `status-banner status-${kind}`;

    const mainEl = document.createElement("div");
    mainEl.textContent = mainText;
    banner.appendChild(mainEl);

    if (metaText) {
      const metaEl = document.createElement("div");
      metaEl.className = "status-meta";
      metaEl.textContent = metaText;
      banner.appendChild(metaEl);
    }

    if (Array.isArray(actionButtons) && actionButtons.length > 0) {
      const actionRow = document.createElement("div");
      actionRow.className = "sim-actions";
      for (const spec of actionButtons) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn btn-outline btn-xs";
        btn.textContent = spec.label;
        btn.addEventListener("click", spec.onClick);
        actionRow.appendChild(btn);
      }
      banner.appendChild(actionRow);
    }

    if (simTxId && state.simulatorEnabled) {
      const simRow = document.createElement("div");
      simRow.className = "sim-actions";

      const buttons = [
        { label: "Simulate Paid", outcome: "SUCCESS" },
        { label: "Cancel", outcome: "CANCELLED" },
        { label: "Timeout", outcome: "TIMED_OUT" }
      ];

      for (const spec of buttons) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn btn-outline btn-xs";
        btn.textContent = spec.label;
        btn.addEventListener("click", async () => {
          btn.disabled = true;
          try {
            const data = await simulateOutcome(simTxId, spec.outcome);
            handleResolvedTransaction(data.transaction);
            loadTransactions();
          } catch (err) {
            renderBanner("error", err.message);
          }
        });
        simRow.appendChild(btn);
      }
      banner.appendChild(simRow);
    }
  }

  function showManualRetryBanner(tx, prefixNote) {
    setPill("TIMED_OUT");
    renderBanner(
      "error",
      prefixNote || "Payment timed out (1037 — user unreachable).",
      `${tx.result_desc || "Ask customer to unlock phone and check cellular signal."}`,
      null,
      [
        {
          label: "Retry STK Push",
          onClick: () => {
            autoRetryStopped = false;
            initiateAttempt({
              phone: lastPhone,
              amount: lastAmount,
              attemptGroupId: currentAttemptGroupId,
              attemptNumber: currentAttemptNumber + 1
            });
          }
        }
      ]
    );
  }

  function startRetryCountdown(tx) {
    stopTimers();
    const nextAttempt = currentAttemptNumber + 1;
    const totalMax = MAX_AUTO_RETRIES_1037 + 1;
    let remaining = RETRY_COOLDOWN_SEC;

    const triggerRetryNow = () => {
      stopTimers();
      initiateAttempt({
        phone: lastPhone,
        amount: lastAmount,
        attemptGroupId: currentAttemptGroupId,
        attemptNumber: nextAttempt
      });
    };

    const drawCountdown = () => {
      setPill("PENDING", `Retrying (${nextAttempt}/${totalMax})`);
      renderBanner(
        "info",
        `Phone unreachable (1037). Retrying in ${remaining}s (Attempt ${nextAttempt} of ${totalMax})...`,
        "Ask customer to unlock phone and check cellular signal.",
        null,
        [
          {
            label: "Retry Now",
            onClick: triggerRetryNow
          },
          {
            label: "Stop",
            onClick: () => {
              stopTimers();
              autoRetryStopped = true;
              showManualRetryBanner(
                tx,
                `Auto-retry stopped after Attempt ${currentAttemptNumber}.`
              );
            }
          }
        ]
      );
    };

    drawCountdown();
    retryCountdownTimer = setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        triggerRetryNow();
        return;
      }
      drawCountdown();
    }, 1000);
  }

  function handleResolvedTransaction(tx) {
    if (!tx) return false;
    stopTimers();

    if (tx.status === "SUCCESS") {
      setPill(tx.status);
      const receiptActions = [
        {
          label: "Receipt",
          onClick: () => openReceiptModal(tx)
        }
      ];
      if (tx.mpesa_receipt_number) {
        renderBanner(
          "success",
          `Payment confirmed — M-Pesa Receipt: ${tx.mpesa_receipt_number}`,
          `KES ${Number(tx.amount).toLocaleString()} from ${maskPhone(tx.phone_number)}`,
          null,
          receiptActions
        );
      } else {
        renderBanner(
          "success",
          "Payment confirmed — awaiting M-Pesa receipt code",
          `KES ${Number(tx.amount).toLocaleString()} from ${maskPhone(tx.phone_number)}`,
          null,
          receiptActions
        );
      }
      return true;
    }

    if (isTimeout1037(tx) && lastPhone && lastAmount > 0) {
      if (!autoRetryStopped && currentAttemptNumber <= MAX_AUTO_RETRIES_1037) {
        startRetryCountdown(tx);
        return true;
      }
      showManualRetryBanner(
        tx,
        `Phone unreachable after ${currentAttemptNumber} attempt${currentAttemptNumber > 1 ? "s" : ""} (1037).`
      );
      return true;
    }

    if (["FAILED", "CANCELLED", "TIMED_OUT"].includes(tx.status)) {
      setPill(tx.status);
      renderBanner(
        "error",
        `Payment ${tx.status.toLowerCase().replace("_", " ")}`,
        tx.result_desc || "Transaction did not complete."
      );
      return true;
    }
    return false;
  }

  function startPolling(txId) {
    stopTimers();
    activeTxId = txId;
    const startedAt = Date.now();
    let attempts = 0;

    const updatePendingBanner = () => {
      const elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
      const attemptPrefix =
        currentAttemptNumber > 1
          ? `Attempt ${currentAttemptNumber} of ${MAX_AUTO_RETRIES_1037 + 1} · `
          : "";
      renderBanner(
        "info",
        "Prompt sent. Check the phone and enter your M-Pesa PIN.",
        `${attemptPrefix}Waiting for confirmation (${elapsedSec}s)...`,
        txId
      );
    };

    updatePendingBanner();
    elapsedTimer = setInterval(updatePendingBanner, 1000);

    const scheduleNext = (delayMs) => {
      if (attempts >= MAX_POLL_ATTEMPTS) {
        stopTimers();
        renderBanner(
          "info",
          "Still awaiting gateway callback.",
          "Check the Transaction Records table below or use Refresh.",
          txId
        );
        loadTransactions();
        return;
      }

      pollTimer = setTimeout(async () => {
        attempts += 1;
        if (activeTxId !== txId || !state.user) return;
        try {
          const res = await apiFetch(`/api/payments/${encodeURIComponent(txId)}`);
          if (res.ok) {
            const tx = await res.json();
            if (handleResolvedTransaction(tx)) {
              loadTransactions();
              return;
            }
          }
        } catch {
          // Retry on transient network hiccup
        }
        scheduleNext(POLL_INTERVAL_MS);
      }, delayMs);
    };

    if (typeof window.EventSource === "function") {
      try {
        sseSource = new window.EventSource(`/api/payments/${encodeURIComponent(txId)}/events`);
        sseSource.addEventListener("status", (event) => {
          if (activeTxId !== txId || !state.user) return;
          try {
            const tx = JSON.parse(event.data);
            if (handleResolvedTransaction(tx)) {
              loadTransactions();
            }
          } catch {
            // Ignore malformed SSE payload
          }
        });
        sseSource.addEventListener("error", () => {
          if (sseSource) {
            sseSource.close();
            sseSource = null;
            if (activeTxId === txId && !pollTimer) {
              scheduleNext(POLL_INTERVAL_MS);
            }
          }
        });
        return;
      } catch {
        sseSource = null;
      }
    }

    scheduleNext(INITIAL_POLL_DELAY_MS);
  }

  async function initiateAttempt({ phone, amount, reference = lastReference, attemptGroupId, attemptNumber }) {
    stopTimers();
    lastPhone = phone;
    lastAmount = amount;
    lastReference = reference || "";
    currentAttemptGroupId = attemptGroupId;
    currentAttemptNumber = attemptNumber;

    submitBtn.disabled = true;
    setPill("PENDING", "Sending...");
    const attemptNote =
      attemptNumber > 1
        ? ` (Attempt ${attemptNumber} of ${MAX_AUTO_RETRIES_1037 + 1})`
        : "";
    renderBanner(
      "info",
      `Sending STK Push to ${phone} for KES ${amount.toLocaleString()}${attemptNote}...`
    );

    const idempotencyKey = generateUuid();

    try {
      const res = await apiFetch("/api/payments/stk-push", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey
        },
        body: JSON.stringify({
          phone_number: phone,
          amount,
          slot_label: slotLabel,
          reference: lastReference || undefined,
          attempt_group_id: attemptGroupId,
          attempt_number: attemptNumber
        })
      });

      const data = await res.json().catch(() => ({}));
      if (res.status === 401) return;

      if (res.status === 409 && data.status === "SUCCESS") {
        handleResolvedTransaction({
          status: "SUCCESS",
          amount,
          phone_number: phone,
          mpesa_receipt_number: data.mpesa_receipt_number || null
        });
        await loadTransactions();
        return;
      }

      if (!res.ok) {
        setPill("FAILED");
        renderBanner("error", data.error || "Failed to initiate STK Push.");
        await loadTransactions();
        return;
      }

      currentAttemptGroupId = data.attempt_group_id || attemptGroupId;
      currentAttemptNumber = Number(data.attempt_number || attemptNumber);
      setPill("PENDING");
      await loadTransactions();
      startPolling(data.transaction_id);
    } catch {
      setPill("FAILED");
      renderBanner("error", "Network error while sending STK Push.");
    } finally {
      setTimeout(() => {
        submitBtn.disabled = false;
      }, 1200);
    }
  }

  function resetCard() {
    stopTimers();
    activeTxId = null;
    currentAttemptGroupId = null;
    currentAttemptNumber = 1;
    lastPhone = "";
    lastAmount = 0;
    lastReference = "";
    autoRetryStopped = false;
    form.reset();
    phoneHint.className = "field-hint";
    phoneHint.textContent = "Format: 07XXXXXXXX or 2547XXXXXXXX";
    banner.className = "status-banner hidden";
    banner.textContent = "";
    setPill("READY", "Ready");
    submitBtn.disabled = false;
  }

  phoneInput.addEventListener("input", () => {
    const raw = phoneInput.value.trim();
    if (!raw) {
      phoneHint.className = "field-hint";
      phoneHint.textContent = "Format: 07XXXXXXXX or 2547XXXXXXXX";
      return;
    }
    const normalized = normalizePhone(raw);
    if (normalized) {
      phoneHint.className = "field-hint valid";
      phoneHint.textContent = `Normalized: ${normalized}`;
    } else {
      phoneHint.className = "field-hint invalid";
      phoneHint.textContent = "Enter 07XXXXXXXX, 01XXXXXXXX, or 2547XXXXXXXX";
    }
  });

  resetBtn.addEventListener("click", resetCard);

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const phone = normalizePhone(phoneInput.value);
    const amount = Number(amountInput.value);

    if (!phone) {
      setPill("FAILED", "Invalid");
      renderBanner("error", "Enter a valid Kenyan mobile money number (07... or 2547...).");
      phoneInput.focus();
      return;
    }
    if (!Number.isInteger(amount) || amount < 1 || amount > 250000) {
      setPill("FAILED", "Invalid");
      renderBanner("error", "Amount must be a whole number between 1 and 250,000 KES.");
      amountInput.focus();
      return;
    }

    autoRetryStopped = false;
    await initiateAttempt({
      phone,
      amount,
      reference: refInput ? refInput.value.trim() : "",
      attemptGroupId: generateUuid(),
      attemptNumber: 1
    });
  });

  return { index, el: cardEl, setSlotLabel, resetCard, stopTimers };
}

function createPromptCardElement(index) {
  const num = index + 1;
  const article = document.createElement("article");
  article.className = "card prompt-card";
  article.dataset.slot = `Prompt ${num}`;
  article.dataset.slotIndex = String(index);

  const header = document.createElement("div");
  header.className = "card-header";
  const title = document.createElement("h3");
  title.dataset.role = "slotTitle";
  title.textContent = `Prompt ${num}`;
  const pill = document.createElement("span");
  pill.className = "state-pill state-ready";
  pill.dataset.role = "pill";
  pill.textContent = "Ready";
  header.append(title, pill);

  const form = document.createElement("form");
  form.className = "prompt-form";
  form.dataset.role = "form";
  form.noValidate = true;

  const fieldRow = document.createElement("div");
  fieldRow.className = "field-row";

  const phoneField = document.createElement("div");
  phoneField.className = "field";
  const phoneLabel = document.createElement("label");
  phoneLabel.setAttribute("for", `phone-${num}`);
  phoneLabel.textContent = "Phone Number";
  const phoneInput = document.createElement("input");
  phoneInput.id = `phone-${num}`;
  phoneInput.name = "phone";
  phoneInput.type = "tel";
  phoneInput.autocomplete = "tel";
  phoneInput.placeholder = "0712345678 or 2547...";
  phoneInput.required = true;
  phoneField.append(phoneLabel, phoneInput);

  const amountField = document.createElement("div");
  amountField.className = "field";
  const amountLabel = document.createElement("label");
  amountLabel.setAttribute("for", `amount-${num}`);
  amountLabel.textContent = "Amount (KES)";
  const amountInput = document.createElement("input");
  amountInput.id = `amount-${num}`;
  amountInput.name = "amount";
  amountInput.type = "number";
  amountInput.min = "1";
  amountInput.max = "250000";
  amountInput.step = "1";
  amountInput.placeholder = "e.g. 100";
  amountInput.required = true;
  amountField.append(amountLabel, amountInput);

  fieldRow.append(phoneField, amountField);

  const refField = document.createElement("div");
  refField.className = "field field-ref";
  const refInput = document.createElement("input");
  refInput.id = `ref-${num}`;
  refInput.name = "reference";
  refInput.type = "text";
  refInput.maxLength = 48;
  refInput.placeholder = "Order / Invoice # (optional)";
  refInput.setAttribute("aria-label", "Order or invoice reference (optional)");
  refField.appendChild(refInput);

  const hint = document.createElement("p");
  hint.className = "field-hint";
  hint.dataset.role = "phoneHint";
  hint.textContent = "Format: 07XXXXXXXX or 2547XXXXXXXX";

  const actions = document.createElement("div");
  actions.className = "form-actions";
  const submitBtn = document.createElement("button");
  submitBtn.type = "submit";
  submitBtn.className = "btn btn-primary";
  submitBtn.dataset.role = "submitBtn";
  submitBtn.textContent = "Send STK Push";
  const resetBtn = document.createElement("button");
  resetBtn.type = "button";
  resetBtn.className = "btn btn-ghost";
  resetBtn.dataset.role = "resetBtn";
  resetBtn.textContent = "Reset";
  actions.append(submitBtn, resetBtn);

  form.append(fieldRow, refField, hint, actions);

  const banner = document.createElement("div");
  banner.className = "status-banner hidden";
  banner.dataset.role = "statusBanner";
  banner.setAttribute("aria-live", "polite");

  article.append(header, form, banner);
  return article;
}

function ensureDeckControllers(targetCount) {
  while (cardControllers.length < targetCount) {
    const idx = cardControllers.length;
    const el = createPromptCardElement(idx);
    promptGrid.appendChild(el);
    const ctrl = setupPromptCard(el);
    const customLabel =
      idx < 3 && Array.isArray(state.user?.prompt_labels) ? state.user.prompt_labels[idx] : null;
    if (customLabel) {
      ctrl.setSlotLabel(customLabel);
    }
    cardControllers.push(ctrl);
  }
}

function syncPromptDecks() {
  if (!promptGrid) return;
  const isMobile = mobileViewportQuery.matches;
  const targetCount = isMobile
    ? state.mobileDeckCount
    : state.desktopSetCount * DESKTOP_SET_SIZE;

  ensureDeckControllers(targetCount);
  promptGrid.dataset.decksReady = "true";

  cardControllers.forEach((ctrl, idx) => {
    ctrl.el.classList.toggle("hidden", idx >= targetCount);
  });

  if (mobileDeckCountLabel) {
    mobileDeckCountLabel.textContent = `${state.mobileDeckCount} / ${MOBILE_MAX_DECKS}`;
  }
  if (mobileDeckMinusBtn) {
    mobileDeckMinusBtn.disabled = state.mobileDeckCount <= MOBILE_MIN_DECKS;
  }
  if (mobileDeckPlusBtn) {
    mobileDeckPlusBtn.disabled = state.mobileDeckCount >= MOBILE_MAX_DECKS;
  }

  const totalDesktop = state.desktopSetCount * DESKTOP_SET_SIZE;
  if (desktopDeckCountLabel) {
    desktopDeckCountLabel.textContent =
      state.desktopSetCount === 1
        ? "3 Decks"
        : `${totalDesktop} Decks (${state.desktopSetCount} sets)`;
  }
  if (desktopRemoveSetBtn) {
    desktopRemoveSetBtn.classList.toggle("hidden", state.desktopSetCount <= DESKTOP_MIN_SETS);
  }
  if (desktopAddSetBtn) {
    desktopAddSetBtn.disabled = state.desktopSetCount >= DESKTOP_MAX_SETS;
  }

  if (promptsSectionHint) {
    if (isMobile) {
      promptsSectionHint.textContent = `${state.mobileDeckCount} of ${MOBILE_MAX_DECKS} prompt ${
        state.mobileDeckCount === 1 ? "deck" : "decks"
      } active — tap + to add up to ${MOBILE_MAX_DECKS}`;
    } else {
      promptsSectionHint.textContent = `${totalDesktop} ready prompt decks (${state.desktopSetCount} ${
        state.desktopSetCount === 1 ? "set" : "sets"
      } of 3) — submit independently or concurrently`;
    }
  }
}

function renderSummary(summary) {
  const s = summary || {};
  metricCollected.textContent = `KES ${Number(s.total_collected || 0).toLocaleString()}`;
  metricSuccess.textContent = Number(s.success_count || 0).toLocaleString();
  metricPending.textContent = Number(s.pending_count || 0).toLocaleString();
  metricFailed.textContent = Number(s.failed_count || 0).toLocaleString();
}

function showActionsColumn() {
  return true;
}

function formatLocalYmd(dateObj) {
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, "0");
  const d = String(dateObj.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function computePresetRange(preset) {
  const now = new Date();
  if (preset === "today") {
    const ymd = formatLocalYmd(now);
    return { from: ymd, to: ymd };
  }
  if (preset === "yesterday") {
    const y = new Date(now);
    y.setDate(y.getDate() - 1);
    const ymd = formatLocalYmd(y);
    return { from: ymd, to: ymd };
  }
  if (preset === "7d") {
    const start = new Date(now);
    start.setDate(start.getDate() - 6);
    return { from: formatLocalYmd(start), to: formatLocalYmd(now) };
  }
  return { from: "", to: "" };
}

function wireDatePresetBar(containerEl, fromInput, toInput, onChange) {
  if (!containerEl || !fromInput || !toInput) return;
  const setActive = (preset) => {
    for (const btn of containerEl.querySelectorAll(".date-preset")) {
      btn.classList.toggle("active", btn.dataset.preset === preset);
    }
  };
  containerEl.addEventListener("click", (e) => {
    const btn = e.target.closest(".date-preset");
    if (!btn) return;
    const preset = btn.dataset.preset || "all";
    const { from, to } = computePresetRange(preset);
    fromInput.value = from;
    toInput.value = to;
    setActive(preset);
    onChange();
  });
  const handleManual = () => {
    setActive(!fromInput.value && !toInput.value ? "all" : "");
    onChange();
  };
  fromInput.addEventListener("change", handleManual);
  toInput.addEventListener("change", handleManual);
}

function renderTransactionsTable(items) {
  txTableBody.textContent = "";
  const hasActions = showActionsColumn();
  const colSpan = hasActions ? 7 : 6;

  if (!Array.isArray(items) || items.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = colSpan;
    td.className = "empty-cell";
    td.textContent = "No matching transactions yet. Use any of the payment prompts above.";
    tr.appendChild(td);
    txTableBody.appendChild(tr);
    return;
  }

  for (const row of items) {
    const tr = document.createElement("tr");

    const timeTd = document.createElement("td");
    timeTd.textContent = formatTime(row.created_at);
    tr.appendChild(timeTd);

    const slotTd = document.createElement("td");
    const slotWrap = document.createElement("span");
    slotWrap.className = "slot-cell";
    const slotName = document.createElement("span");
    slotName.textContent = row.slot_label || "-";
    slotWrap.appendChild(slotName);
    if (Number(row.attempt_number) > 1) {
      const attemptBadge = document.createElement("span");
      attemptBadge.className = "attempt-badge";
      attemptBadge.textContent = `#${row.attempt_number}`;
      attemptBadge.title = `Retry attempt #${row.attempt_number}`;
      slotWrap.appendChild(attemptBadge);
    }
    if (row.reference) {
      const refBadge = document.createElement("span");
      refBadge.className = "ref-badge";
      refBadge.textContent = row.reference;
      refBadge.title = `Reference: ${row.reference}`;
      slotWrap.appendChild(refBadge);
    }
    slotTd.appendChild(slotWrap);
    tr.appendChild(slotTd);

    const phoneTd = document.createElement("td");
    phoneTd.className = "mono";
    phoneTd.textContent = state.maskPhones ? maskPhone(row.phone_number) : row.phone_number;
    tr.appendChild(phoneTd);

    const amountTd = document.createElement("td");
    amountTd.textContent = Number(row.amount).toLocaleString();
    tr.appendChild(amountTd);

    const statusTd = document.createElement("td");
    const badge = document.createElement("span");
    badge.className = `state-pill ${statusPillClass(row.status)}`;
    badge.textContent = row.status;
    statusTd.appendChild(badge);
    tr.appendChild(statusTd);

    const noteTd = document.createElement("td");
    noteTd.className = "note-cell";
    if (row.mpesa_receipt_number) {
      noteTd.classList.add("receipt-code");
      noteTd.textContent = row.mpesa_receipt_number;
      noteTd.title = row.result_desc || row.mpesa_receipt_number;
    } else if (row.status === "SUCCESS") {
      noteTd.classList.add("receipt-pending");
      noteTd.textContent = "Pending receipt";
      noteTd.title = row.result_desc || "Awaiting M-Pesa receipt code";
    } else if (row.status === "PENDING") {
      noteTd.textContent = "-";
      noteTd.title = row.result_desc || "";
    } else {
      const noteText = row.result_desc || "-";
      noteTd.textContent = noteText;
      noteTd.title = noteText;
    }
    tr.appendChild(noteTd);

    if (hasActions) {
      const actionTd = document.createElement("td");
      if (row.status === "PENDING") {
        const wrap = document.createElement("div");
        wrap.className = "row-actions";

        if (state.simulatorEnabled) {
          for (const [label, outcome] of [
            ["Pay", "SUCCESS"],
            ["Cancel", "CANCELLED"],
            ["Expire", "TIMED_OUT"]
          ]) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "btn btn-outline btn-xs";
            btn.textContent = label;
            btn.addEventListener("click", async () => {
              btn.disabled = true;
              try {
                await simulateOutcome(row.id, outcome);
                await loadTransactions();
              } catch {
                btn.disabled = false;
              }
            });
            wrap.appendChild(btn);
          }
        } else if (state.statusCheckEnabled) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "btn btn-outline btn-xs";
          btn.textContent = "Check Status";
          btn.addEventListener("click", async () => {
            btn.disabled = true;
            btn.textContent = "Checking...";
            try {
              await checkTransactionStatus(row.id);
              await loadTransactions();
            } catch {
              btn.disabled = false;
              btn.textContent = "Check Status";
            }
          });
          wrap.appendChild(btn);
        }

        actionTd.appendChild(wrap);
      } else if (row.status === "SUCCESS") {
        const wrap = document.createElement("div");
        wrap.className = "row-actions";
        if (state.statusCheckEnabled && !row.mpesa_receipt_number) {
          const fetchBtn = document.createElement("button");
          fetchBtn.type = "button";
          fetchBtn.className = "btn btn-outline btn-xs";
          fetchBtn.textContent = "Fetch Receipt";
          fetchBtn.addEventListener("click", async () => {
            fetchBtn.disabled = true;
            fetchBtn.textContent = "Checking...";
            try {
              await checkTransactionStatus(row.id);
              await loadTransactions();
            } catch {
              fetchBtn.disabled = false;
              fetchBtn.textContent = "Fetch Receipt";
            }
          });
          wrap.appendChild(fetchBtn);
        }
        const recBtn = document.createElement("button");
        recBtn.type = "button";
        recBtn.className = "btn btn-outline btn-xs";
        recBtn.textContent = "Receipt";
        recBtn.addEventListener("click", () => openReceiptModal(row));
        wrap.appendChild(recBtn);
        actionTd.appendChild(wrap);
      } else {
        actionTd.textContent = "-";
      }
      tr.appendChild(actionTd);
    }

    txTableBody.appendChild(tr);
  }
}

async function loadTransactions() {
  if (!state.user) return;
  const params = new URLSearchParams({
    status: statusFilter.value,
    q: searchInput.value.trim(),
    from: txFromDate?.value || "",
    to: txToDate?.value || "",
    page: String(state.page),
    pageSize: String(state.pageSize)
  });

  try {
    const res = await apiFetch(`/api/payments?${params.toString()}`);
    if (res.status === 401) return;
    if (!res.ok) throw new Error("Failed to fetch transactions");
    const data = await res.json();

    state.page = data.page || 1;
    state.totalPages = data.totalPages || 1;

    renderSummary(data.summary);
    renderTransactionsTable(data.items);

    pageInfo.textContent = `Page ${state.page} of ${state.totalPages} (${data.total || 0} records)`;
    prevPageBtn.disabled = state.page <= 1;
    nextPageBtn.disabled = state.page >= state.totalPages;
  } catch {
    txTableBody.textContent = "";
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = showActionsColumn() ? 7 : 6;
    td.className = "empty-cell";
    td.textContent = "Could not load transactions. Please click Refresh.";
    tr.appendChild(td);
    txTableBody.appendChild(tr);
  }
}

async function loadConfig() {
  try {
    const res = await fetch("/api/config");
    const cfg = await res.json();
    state.environment = String(cfg.environment || "mock").toLowerCase();
    state.simulatorEnabled = Boolean(cfg.simulatorEnabled);
    state.statusCheckEnabled = Boolean(cfg.statusCheckEnabled);

    const badgeClass =
      state.environment === "live"
        ? "env-badge env-live"
        : state.environment === "sandbox"
          ? "env-badge env-sandbox"
          : "env-badge env-mock";
    const badgeText = state.environment === "live" ? "LIVE" : "SANDBOX";

    envBadge.className = badgeClass;
    envBadge.textContent = badgeText;
    authEnvBadge.className = badgeClass;
    authEnvBadge.textContent = badgeText;

    if (state.simulatorEnabled) {
      actionsColHeader.textContent = "Mock Actions";
    } else {
      actionsColHeader.textContent = "Actions";
    }
    actionsColHeader.classList.remove("hidden");
  } catch {
    envBadge.className = "env-badge env-mock";
    envBadge.textContent = "SANDBOX";
    authEnvBadge.className = "env-badge env-mock";
    authEnvBadge.textContent = "SANDBOX";
  }
}

async function bootstrapSession() {
  try {
    const res = await fetch("/api/auth/me");
    if (!res.ok) {
      applyUserToUI(null);
      return;
    }
    const data = await res.json();
    applyUserToUI(data.user, data.stats);
    if (data.user?.role === "admin" && isAdminPath()) {
      setAdminViewVisible(true, { updateHistory: false });
    }
    await loadTransactions();
  } catch {
    applyUserToUI(null);
  }
}

// Auth UI listeners
tabSignIn.addEventListener("click", () => setAuthMode("login"));
tabRegister.addEventListener("click", () => setAuthMode("register"));

authForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  hideInlineStatus(authErrorBox);

  const isRegister = state.authMode === "register";
  const endpoint = isRegister ? "/api/auth/register" : "/api/auth/login";
  const payload = {
    email: authEmail.value.trim(),
    password: authPassword.value
  };
  if (isRegister) {
    payload.full_name = authFullName.value.trim();
    payload.business_name = authBusinessName.value.trim();
  } else if (authTotpField && !authTotpField.classList.contains("hidden")) {
    payload.totp_code = authTotpCode.value.trim();
  }

  authSubmitBtn.disabled = true;
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.requires_totp) {
      if (authTotpField) authTotpField.classList.remove("hidden");
      if (authTotpCode) authTotpCode.focus();
      showInlineStatus(authErrorBox, "info", "Enter the 6-digit code from your authenticator app.");
      return;
    }
    if (!res.ok) {
      if (data.requires_totp && authTotpField) authTotpField.classList.remove("hidden");
      showInlineStatus(authErrorBox, "error", data.error || "Authentication failed.");
      return;
    }
    authForm.reset();
    if (authTotpField) authTotpField.classList.add("hidden");
    state.page = 1;
    applyUserToUI(data.user, data.stats);
    if (data.user?.role === "admin" && isAdminPath()) {
      setAdminViewVisible(true, { updateHistory: false });
    }
    await loadTransactions();
  } catch {
    showInlineStatus(authErrorBox, "error", "Network error. Please try again.");
  } finally {
    authSubmitBtn.disabled = false;
  }
});

logoutBtn.addEventListener("click", async () => {
  try {
    await fetch("/api/auth/logout", { method: "POST" });
  } catch {
    // Ignore network error on logout
  }
  applyUserToUI(null);
});

// Profile modal listeners
profileBtn.addEventListener("click", openProfileModal);
closeProfileModalBtn.addEventListener("click", closeProfileModal);
profileModal.addEventListener("click", (e) => {
  if (e.target === profileModal) closeProfileModal();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (!profileModal.classList.contains("hidden")) closeProfileModal();
    if (!resetPasswordModal.classList.contains("hidden")) closeResetPwModal();
    if (receiptModal && !receiptModal.classList.contains("hidden")) closeReceiptModal();
  }
});

profileDetailsForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  hideInlineStatus(profileDetailsStatus);

  const res = await apiFetch("/api/profile", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      full_name: profFullName.value.trim(),
      business_name: profBusinessName.value.trim(),
      phone_number: profPhone.value.trim(),
      prompt_labels: [profLabel1.value.trim(), profLabel2.value.trim(), profLabel3.value.trim()]
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    showInlineStatus(profileDetailsStatus, "error", data.error || "Could not update profile.");
    return;
  }
  applyUserToUI(data.user);
  showInlineStatus(profileDetailsStatus, "success", "Profile details saved.");
});

gatewayKeyForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  hideInlineStatus(gatewayKeyStatus);

  const apiKey = profGatewayKey.value.trim();
  if (!apiKey) {
    showInlineStatus(gatewayKeyStatus, "error", "Enter a custom API key or click Use Shared Key.");
    return;
  }

  const res = await apiFetch("/api/profile/gateway-key", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_key: apiKey })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    showInlineStatus(gatewayKeyStatus, "error", data.error || "Could not save API key.");
    return;
  }
  profGatewayKey.value = "";
  applyUserToUI(data.user);
  showInlineStatus(gatewayKeyStatus, "success", "Custom merchant API key saved and encrypted.");
});

clearGatewayKeyBtn.addEventListener("click", async () => {
  hideInlineStatus(gatewayKeyStatus);
  const res = await apiFetch("/api/profile/gateway-key", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clear: true })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    showInlineStatus(gatewayKeyStatus, "error", data.error || "Could not reset key.");
    return;
  }
  profGatewayKey.value = "";
  applyUserToUI(data.user);
  showInlineStatus(gatewayKeyStatus, "success", "Reverted to shared platform API key.");
});

passwordForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  hideInlineStatus(passwordStatus);

  const res = await apiFetch("/api/profile/password", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      current_password: profCurrentPassword.value,
      new_password: profNewPassword.value
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    showInlineStatus(passwordStatus, "error", data.error || "Could not update password.");
    return;
  }
  profCurrentPassword.value = "";
  profNewPassword.value = "";
  showInlineStatus(passwordStatus, "success", "Password updated. Other sessions signed out.");
});

// Table controls
let searchDebounce = null;
searchInput.addEventListener("input", () => {
  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(() => {
    state.page = 1;
    loadTransactions();
  }, 220);
});

statusFilter.addEventListener("change", () => {
  state.page = 1;
  loadTransactions();
});

refreshBtn.addEventListener("click", loadTransactions);

maskToggleBtn.addEventListener("click", () => {
  state.maskPhones = !state.maskPhones;
  maskToggleBtn.textContent = state.maskPhones ? "Show Full Phones" : "Mask Phones";
  loadTransactions();
});

exportCsvBtn.addEventListener("click", () => {
  const params = new URLSearchParams({
    status: statusFilter.value,
    q: searchInput.value.trim(),
    from: txFromDate?.value || "",
    to: txToDate?.value || ""
  });
  window.location.href = `/api/payments/export?${params.toString()}`;
});

wireDatePresetBar(txDatePresets, txFromDate, txToDate, () => {
  state.page = 1;
  loadTransactions();
});

prevPageBtn.addEventListener("click", () => {
  if (state.page > 1) {
    state.page -= 1;
    loadTransactions();
  }
});

nextPageBtn.addEventListener("click", () => {
  if (state.page < state.totalPages) {
    state.page += 1;
    loadTransactions();
  }
});

for (const card of document.querySelectorAll(".prompt-card")) {
  cardControllers.push(setupPromptCard(card));
}

if (mobileDeckPlusBtn) {
  mobileDeckPlusBtn.addEventListener("click", () => {
    if (state.mobileDeckCount < MOBILE_MAX_DECKS) {
      state.mobileDeckCount += 1;
      syncPromptDecks();
    }
  });
}

if (mobileDeckMinusBtn) {
  mobileDeckMinusBtn.addEventListener("click", () => {
    if (state.mobileDeckCount > MOBILE_MIN_DECKS) {
      const removedCtrl = cardControllers[state.mobileDeckCount - 1];
      if (removedCtrl) removedCtrl.resetCard();
      state.mobileDeckCount -= 1;
      syncPromptDecks();
    }
  });
}

if (desktopAddSetBtn) {
  desktopAddSetBtn.addEventListener("click", () => {
    if (state.desktopSetCount < DESKTOP_MAX_SETS) {
      state.desktopSetCount += 1;
      syncPromptDecks();
    }
  });
}

if (desktopRemoveSetBtn) {
  desktopRemoveSetBtn.addEventListener("click", () => {
    if (state.desktopSetCount > DESKTOP_MIN_SETS) {
      const startIdx = (state.desktopSetCount - 1) * DESKTOP_SET_SIZE;
      const endIdx = state.desktopSetCount * DESKTOP_SET_SIZE;
      for (let i = startIdx; i < endIdx; i += 1) {
        if (cardControllers[i]) cardControllers[i].resetCard();
      }
      state.desktopSetCount -= 1;
      syncPromptDecks();
    }
  });
}

if (typeof mobileViewportQuery.addEventListener === "function") {
  mobileViewportQuery.addEventListener("change", syncPromptDecks);
} else if (typeof mobileViewportQuery.addListener === "function") {
  mobileViewportQuery.addListener(syncPromptDecks);
}

syncPromptDecks();

// Admin Panel functions & listeners
function isAdminPath() {
  return /^\/admin\/?$/.test(window.location.pathname);
}

function setAdminViewVisible(visible, { updateHistory = true } = {}) {
  state.isAdminView = Boolean(visible && state.user?.role === "admin");
  consoleMain.classList.toggle("hidden", state.isAdminView);
  adminView.classList.toggle("hidden", !state.isAdminView);
  adminToggleBtn.textContent = state.isAdminView ? "Payment Console" : "Admin Panel";
  if (updateHistory && window.history?.pushState) {
    if (state.isAdminView && !isAdminPath()) {
      window.history.pushState({ view: "admin" }, "", "/admin");
    } else if (!state.isAdminView && isAdminPath()) {
      window.history.pushState({ view: "console" }, "", "/");
    }
  }
  if (state.isAdminView) {
    loadAdminAll();
  }
}

function setAdminSubTab(tab) {
  state.adminActiveTab = tab;
  adminTabUsers.classList.toggle("active", tab === "users");
  adminTabUsers.setAttribute("aria-selected", String(tab === "users"));
  adminTabTx.classList.toggle("active", tab === "tx");
  adminTabTx.setAttribute("aria-selected", String(tab === "tx"));
  adminTabShift.classList.toggle("active", tab === "shift");
  adminTabShift.setAttribute("aria-selected", String(tab === "shift"));
  adminTabCallbacks.classList.toggle("active", tab === "callbacks");
  adminTabCallbacks.setAttribute("aria-selected", String(tab === "callbacks"));
  adminTabAudit.classList.toggle("active", tab === "audit");
  adminTabAudit.setAttribute("aria-selected", String(tab === "audit"));

  adminPaneUsers.classList.toggle("hidden", tab !== "users");
  adminPaneTx.classList.toggle("hidden", tab !== "tx");
  adminPaneShift.classList.toggle("hidden", tab !== "shift");
  adminPaneCallbacks.classList.toggle("hidden", tab !== "callbacks");
  adminPaneAudit.classList.toggle("hidden", tab !== "audit");

  if (tab === "users") loadAdminUsers();
  else if (tab === "tx") loadAdminTransactions();
  else if (tab === "shift") loadAdminShiftSummary();
  else if (tab === "callbacks") loadAdminCallbacks();
  else if (tab === "audit") loadAdminAuditLogs();
}

function openResetPwModal(user) {
  state.resetPwUserId = user.id;
  resetPwTargetSub.textContent = `${user.full_name} (${user.email})`;
  adminResetPwInput.value = "";
  hideInlineStatus(adminResetPwStatus);
  resetPasswordModal.classList.remove("hidden");
  adminResetPwInput.focus();
}

function closeResetPwModal() {
  state.resetPwUserId = null;
  adminResetPwInput.value = "";
  hideInlineStatus(adminResetPwStatus);
  resetPasswordModal.classList.add("hidden");
}

async function loadAdminOverview() {
  const res = await apiFetch("/api/admin/overview");
  if (!res.ok) return;
  const ov = await res.json();
  adminStatCollected.textContent = `KES ${Number(ov.total_collected || 0).toLocaleString()}`;
  adminStatToday.textContent = `KES ${Number(ov.today_collected || 0).toLocaleString()}`;
  adminStatUsers.textContent = `${Number(ov.active_users || 0)} / ${Number(ov.total_users || 0)}`;
  adminStatTxBreakdown.textContent = `${Number(ov.success_count || 0)} / ${Number(ov.pending_count || 0)} / ${Number(ov.failed_count || 0)}`;
}

async function updateAdminUser(userId, payload) {
  hideInlineStatus(adminUsersActionStatus);
  const res = await apiFetch(`/api/admin/users/${encodeURIComponent(userId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    showInlineStatus(adminUsersActionStatus, "error", data.error || "Could not update operator.");
    return;
  }
  showInlineStatus(
    adminUsersActionStatus,
    "success",
    `Updated ${data.user.full_name} (${data.user.role}, ${data.user.is_active ? "Active" : "Suspended"}).`
  );
  await Promise.all([loadAdminOverview(), loadAdminUsers()]);
}

function populateAdminUserFilter(users) {
  const previous = adminTxUserFilter.value || "ALL";
  adminTxUserFilter.textContent = "";
  const allOpt = document.createElement("option");
  allOpt.value = "ALL";
  allOpt.textContent = "All Operators";
  adminTxUserFilter.appendChild(allOpt);

  for (const u of users) {
    const opt = document.createElement("option");
    opt.value = u.id;
    opt.textContent = `${u.full_name} (${u.email})`;
    adminTxUserFilter.appendChild(opt);
  }
  adminTxUserFilter.value = users.some((u) => u.id === previous) ? previous : "ALL";
}

function renderAdminUsersTable(users) {
  adminUsersBody.textContent = "";
  if (!Array.isArray(users) || users.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 7;
    td.className = "empty-cell";
    td.textContent = "No matching operators found.";
    tr.appendChild(td);
    adminUsersBody.appendChild(tr);
    return;
  }

  for (const u of users) {
    const tr = document.createElement("tr");

    const opTd = document.createElement("td");
    const wrap = document.createElement("div");
    wrap.className = "user-cell";
    const nameEl = document.createElement("strong");
    nameEl.textContent = u.full_name;
    const emailEl = document.createElement("small");
    emailEl.textContent = u.email;
    wrap.appendChild(nameEl);
    wrap.appendChild(emailEl);
    opTd.appendChild(wrap);
    tr.appendChild(opTd);

    const bizTd = document.createElement("td");
    bizTd.textContent = u.business_name || "-";
    tr.appendChild(bizTd);

    const roleTd = document.createElement("td");
    const rolePill = document.createElement("span");
    rolePill.className = `state-pill ${u.role === "admin" ? "state-pending" : "state-ready"}`;
    rolePill.textContent = u.role;
    roleTd.appendChild(rolePill);
    tr.appendChild(roleTd);

    const statusTd = document.createElement("td");
    const activePill = document.createElement("span");
    activePill.className = `state-pill ${u.is_active ? "status-active" : "status-suspended"}`;
    activePill.textContent = u.is_active ? "Active" : "Suspended";
    statusTd.appendChild(activePill);
    tr.appendChild(statusTd);

    const keyTd = document.createElement("td");
    keyTd.className = "mono";
    keyTd.textContent = u.has_custom_api_key ? `Custom ••••${u.gateway_key_last4 || ""}` : "Shared";
    tr.appendChild(keyTd);

    const colTd = document.createElement("td");
    colTd.textContent = `${Number(u.total_collected || 0).toLocaleString()} (${Number(u.tx_count || 0)})`;
    tr.appendChild(colTd);

    const actTd = document.createElement("td");
    const actWrap = document.createElement("div");
    actWrap.className = "row-actions";

    const isSelf = state.user && u.id === state.user.id;
    const roleBtn = document.createElement("button");
    roleBtn.type = "button";
    roleBtn.className = "btn btn-outline btn-xs";
    roleBtn.textContent = u.role === "admin" ? "Make User" : "Make Admin";
    roleBtn.disabled = isSelf && u.role === "admin";
    roleBtn.addEventListener("click", () =>
      updateAdminUser(u.id, { role: u.role === "admin" ? "user" : "admin" })
    );
    actWrap.appendChild(roleBtn);

    const suspBtn = document.createElement("button");
    suspBtn.type = "button";
    suspBtn.className = "btn btn-outline btn-xs";
    suspBtn.textContent = u.is_active ? "Suspend" : "Activate";
    suspBtn.disabled = isSelf && u.is_active;
    suspBtn.addEventListener("click", () =>
      updateAdminUser(u.id, { is_active: !u.is_active })
    );
    actWrap.appendChild(suspBtn);

    const pwBtn = document.createElement("button");
    pwBtn.type = "button";
    pwBtn.className = "btn btn-outline btn-xs";
    pwBtn.textContent = "Reset PW";
    pwBtn.addEventListener("click", () => openResetPwModal(u));
    actWrap.appendChild(pwBtn);

    actTd.appendChild(actWrap);
    tr.appendChild(actTd);

    adminUsersBody.appendChild(tr);
  }
}

async function loadAdminUsers() {
  const params = new URLSearchParams({ q: adminUserSearch.value.trim() });
  const res = await apiFetch(`/api/admin/users?${params.toString()}`);
  if (!res.ok) return;
  const data = await res.json();
  const users = data.users || [];
  renderAdminUsersTable(users);
  if (!adminUserSearch.value.trim()) {
    populateAdminUserFilter(users);
  }
}

function renderAdminTransactionsTable(items) {
  adminTxBody.textContent = "";
  if (!Array.isArray(items) || items.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 7;
    td.className = "empty-cell";
    td.textContent = "No platform transactions found.";
    tr.appendChild(td);
    adminTxBody.appendChild(tr);
    return;
  }

  for (const row of items) {
    const tr = document.createElement("tr");

    const timeTd = document.createElement("td");
    timeTd.textContent = formatTime(row.created_at);
    tr.appendChild(timeTd);

    const userTd = document.createElement("td");
    const uWrap = document.createElement("div");
    uWrap.className = "user-cell";
    const uName = document.createElement("strong");
    uName.textContent = row.user_name || "Unassigned";
    const uEmail = document.createElement("small");
    uEmail.textContent = row.user_email || "-";
    uWrap.appendChild(uName);
    uWrap.appendChild(uEmail);
    userTd.appendChild(uWrap);
    tr.appendChild(userTd);

    const slotTd = document.createElement("td");
    const slotWrap = document.createElement("span");
    slotWrap.className = "slot-cell";
    const slotName = document.createElement("span");
    slotName.textContent = row.slot_label || "-";
    slotWrap.appendChild(slotName);
    if (Number(row.attempt_number) > 1) {
      const attemptBadge = document.createElement("span");
      attemptBadge.className = "attempt-badge";
      attemptBadge.textContent = `#${row.attempt_number}`;
      slotWrap.appendChild(attemptBadge);
    }
    slotTd.appendChild(slotWrap);
    tr.appendChild(slotTd);

    const phoneTd = document.createElement("td");
    phoneTd.className = "mono";
    phoneTd.textContent = row.phone_number;
    tr.appendChild(phoneTd);

    const amountTd = document.createElement("td");
    amountTd.textContent = Number(row.amount).toLocaleString();
    tr.appendChild(amountTd);

    const statusTd = document.createElement("td");
    const badge = document.createElement("span");
    badge.className = `state-pill ${statusPillClass(row.status)}`;
    badge.textContent = row.status;
    statusTd.appendChild(badge);
    tr.appendChild(statusTd);

    const noteTd = document.createElement("td");
    noteTd.className = "note-cell";
    if (row.mpesa_receipt_number) {
      noteTd.classList.add("receipt-code");
      noteTd.textContent = row.mpesa_receipt_number;
      noteTd.title = row.result_desc || row.mpesa_receipt_number;
    } else if (row.status === "SUCCESS") {
      noteTd.classList.add("receipt-pending");
      noteTd.textContent = "Pending receipt";
      noteTd.title = row.result_desc || "";
    } else {
      noteTd.textContent = row.result_desc || "-";
      noteTd.title = row.result_desc || "";
    }
    tr.appendChild(noteTd);

    adminTxBody.appendChild(tr);
  }
}

async function loadAdminTransactions() {
  const params = new URLSearchParams({
    userId: adminTxUserFilter.value || "ALL",
    status: adminTxStatusFilter.value || "ALL",
    q: adminTxSearch.value.trim(),
    from: adminTxFromDate?.value || "",
    to: adminTxToDate?.value || "",
    page: String(state.adminTxPage),
    pageSize: String(state.adminTxPageSize)
  });

  const res = await apiFetch(`/api/admin/transactions?${params.toString()}`);
  if (!res.ok) return;
  const data = await res.json();

  state.adminTxPage = data.page || 1;
  state.adminTxTotalPages = data.totalPages || 1;
  renderAdminTransactionsTable(data.items);
  adminTxPageInfo.textContent = `Page ${state.adminTxPage} of ${state.adminTxTotalPages} (${data.total || 0} records)`;
  adminTxPrevBtn.disabled = state.adminTxPage <= 1;
  adminTxNextBtn.disabled = state.adminTxPage >= state.adminTxTotalPages;
}

async function loadAdminShiftSummary() {
  const params = new URLSearchParams({
    from: shiftFromDate?.value || "",
    to: shiftToDate?.value || ""
  });
  const res = await apiFetch(`/api/admin/shift-summary?${params.toString()}`);
  if (!res.ok) return;
  const data = await res.json();
  const totals = data.totals || {};
  shiftTotalCollected.textContent = `KES ${Number(totals.total_collected || 0).toLocaleString()}`;
  shiftTotalSuccess.textContent = Number(totals.success_count || 0).toLocaleString();
  shiftTotalTx.textContent = Number(totals.tx_count || 0).toLocaleString();

  adminShiftBody.textContent = "";
  const operators = data.operators || [];
  if (operators.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 7;
    td.className = "empty-cell";
    td.textContent = "No operators found for this date window.";
    tr.appendChild(td);
    adminShiftBody.appendChild(tr);
    return;
  }

  for (const op of operators) {
    const tr = document.createElement("tr");
    const opTd = document.createElement("td");
    const wrap = document.createElement("div");
    wrap.className = "user-cell";
    const nameEl = document.createElement("strong");
    nameEl.textContent = op.full_name;
    const emailEl = document.createElement("small");
    emailEl.textContent = op.email;
    wrap.append(nameEl, emailEl);
    opTd.appendChild(wrap);

    const bizTd = document.createElement("td");
    bizTd.textContent = op.business_name || "-";
    const txTd = document.createElement("td");
    txTd.textContent = String(op.tx_count || 0);
    const sucTd = document.createElement("td");
    sucTd.className = "text-success";
    sucTd.textContent = String(op.success_count || 0);
    const penTd = document.createElement("td");
    penTd.className = "text-pending";
    penTd.textContent = String(op.pending_count || 0);
    const failTd = document.createElement("td");
    failTd.className = "text-failed";
    failTd.textContent = String(op.failed_count || 0);
    const colTd = document.createElement("td");
    colTd.textContent = Number(op.total_collected || 0).toLocaleString();

    tr.append(opTd, bizTd, txTd, sucTd, penTd, failTd, colTd);
    adminShiftBody.appendChild(tr);
  }
}

async function loadAdminAuditLogs() {
  const res = await apiFetch("/api/admin/audit-logs?limit=50");
  if (!res.ok) return;
  const data = await res.json();
  const logs = data.logs || [];

  adminAuditBody.textContent = "";
  if (logs.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 6;
    td.className = "empty-cell";
    td.textContent = "No admin audit events recorded yet.";
    tr.appendChild(td);
    adminAuditBody.appendChild(tr);
    return;
  }

  for (const log of logs) {
    const tr = document.createElement("tr");
    const timeTd = document.createElement("td");
    timeTd.textContent = formatTime(log.created_at);
    const actorTd = document.createElement("td");
    actorTd.textContent = log.actor_email || "-";
    const actTd = document.createElement("td");
    const pill = document.createElement("span");
    pill.className = "state-pill state-ready";
    pill.textContent = log.action;
    actTd.appendChild(pill);
    const targetTd = document.createElement("td");
    targetTd.textContent = log.target_email || "-";
    const detTd = document.createElement("td");
    detTd.className = "note-cell";
    detTd.textContent = log.details || "-";
    detTd.title = log.details || "";
    const ipTd = document.createElement("td");
    ipTd.className = "mono";
    ipTd.textContent = log.ip_address || "-";
    tr.append(timeTd, actorTd, actTd, targetTd, detTd, ipTd);
    adminAuditBody.appendChild(tr);
  }
}

async function loadAdminCallbacks() {
  const res = await apiFetch("/api/admin/callbacks?limit=50");
  if (!res.ok) return;
  const data = await res.json();
  const logs = data.logs || [];

  adminCallbacksBody.textContent = "";
  if (logs.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 5;
    td.className = "empty-cell";
    td.textContent = "No webhook callback events recorded yet.";
    tr.appendChild(td);
    adminCallbacksBody.appendChild(tr);
    return;
  }

  for (const log of logs) {
    const tr = document.createElement("tr");

    const timeTd = document.createElement("td");
    timeTd.textContent = formatTime(log.received_at);
    tr.appendChild(timeTd);

    const coTd = document.createElement("td");
    coTd.className = "mono";
    coTd.textContent = log.checkout_request_id;
    tr.appendChild(coTd);

    const outTd = document.createElement("td");
    const pill = document.createElement("span");
    pill.className = `state-pill ${log.outcome === "APPLIED" ? "state-success" : "state-ready"}`;
    pill.textContent = log.outcome;
    outTd.appendChild(pill);
    tr.appendChild(outTd);

    const ipTd = document.createElement("td");
    ipTd.className = "mono";
    ipTd.textContent = log.source_ip || "-";
    tr.appendChild(ipTd);

    const txTd = document.createElement("td");
    txTd.className = "mono";
    txTd.textContent = log.transaction_id || "-";
    tr.appendChild(txTd);

    adminCallbacksBody.appendChild(tr);
  }
}

async function loadAdminAll() {
  await loadAdminOverview();
  if (state.adminActiveTab === "users") await loadAdminUsers();
  else if (state.adminActiveTab === "tx") await loadAdminTransactions();
  else if (state.adminActiveTab === "shift") await loadAdminShiftSummary();
  else if (state.adminActiveTab === "callbacks") await loadAdminCallbacks();
  else await loadAdminAuditLogs();
}

async function loadUserSessions() {
  if (!activeSessionsList || !state.user) return;
  const res = await apiFetch("/api/profile/sessions");
  if (!res.ok) return;
  const data = await res.json();
  const sessions = data.sessions || [];
  activeSessionsList.textContent = "";

  if (sessions.length === 0) {
    const empty = document.createElement("p");
    empty.className = "section-hint";
    empty.textContent = "No active sessions found.";
    activeSessionsList.appendChild(empty);
    return;
  }

  for (const s of sessions) {
    const item = document.createElement("div");
    item.className = "session-item";
    const meta = document.createElement("div");
    meta.className = "session-meta";
    const title = document.createElement("strong");
    title.textContent = `${s.user_agent ? s.user_agent.slice(0, 48) : "Browser Session"}${s.is_current ? " (Current)" : ""}`;
    const sub = document.createElement("small");
    sub.textContent = `IP: ${s.ip_address || "-"} · Signed in ${formatTime(s.created_at)}`;
    meta.append(title, sub);

    const revokeBtn = document.createElement("button");
    revokeBtn.type = "button";
    revokeBtn.className = "btn btn-outline btn-xs";
    revokeBtn.textContent = s.is_current ? "Sign Out" : "Revoke";
    revokeBtn.addEventListener("click", async () => {
      revokeBtn.disabled = true;
      hideInlineStatus(sessionsStatusBanner);
      const delRes = await apiFetch(`/api/profile/sessions/${encodeURIComponent(s.id)}`, {
        method: "DELETE"
      });
      const delData = await delRes.json().catch(() => ({}));
      if (!delRes.ok) {
        showInlineStatus(sessionsStatusBanner, "error", delData.error || "Could not revoke session.");
        revokeBtn.disabled = false;
        return;
      }
      if (delData.revoked_current) {
        applyUserToUI(null);
        return;
      }
      showInlineStatus(sessionsStatusBanner, "success", "Session revoked.");
      await loadUserSessions();
    });

    item.append(meta, revokeBtn);
    activeSessionsList.appendChild(item);
  }
}

let pendingTotpUri = "";

if (totpSetupBtn) {
  totpSetupBtn.addEventListener("click", async () => {
    hideInlineStatus(totpStatusBanner);
    const res = await apiFetch("/api/profile/2fa/setup", { method: "POST" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showInlineStatus(totpStatusBanner, "error", data.error || "Could not initialize 2FA.");
      return;
    }
    pendingTotpUri = data.otpauth_uri || "";
    totpSecretCode.textContent = data.secret || "";
    totpSetupArea.classList.remove("hidden");
    totpVerifyCode.focus();
  });
}

if (totpUriCopyBtn) {
  totpUriCopyBtn.addEventListener("click", async () => {
    if (!pendingTotpUri || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(pendingTotpUri);
      showInlineStatus(totpStatusBanner, "success", "Setup URI copied to clipboard.");
    } catch {
      showInlineStatus(totpStatusBanner, "error", "Copy failed; copy the secret manually.");
    }
  });
}

if (totpVerifyForm) {
  totpVerifyForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    hideInlineStatus(totpStatusBanner);
    const res = await apiFetch("/api/profile/2fa/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: totpVerifyCode.value.trim() })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showInlineStatus(totpStatusBanner, "error", data.error || "Verification failed.");
      return;
    }
    totpVerifyCode.value = "";
    totpSetupArea.classList.add("hidden");
    applyUserToUI(data.user);
    showInlineStatus(totpStatusBanner, "success", "Two-factor authentication enabled.");
  });
}

if (totpDisableForm) {
  totpDisableForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    hideInlineStatus(totpStatusBanner);
    const res = await apiFetch("/api/profile/2fa/disable", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        current_password: totpDisablePassword.value,
        code: totpDisableCode.value.trim()
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showInlineStatus(totpStatusBanner, "error", data.error || "Could not disable 2FA.");
      return;
    }
    totpDisablePassword.value = "";
    totpDisableCode.value = "";
    applyUserToUI(data.user);
    showInlineStatus(totpStatusBanner, "success", "Two-factor authentication disabled.");
  });
}

if (refreshSessionsBtn) {
  refreshSessionsBtn.addEventListener("click", loadUserSessions);
}

if (closeReceiptModalBtn) {
  closeReceiptModalBtn.addEventListener("click", closeReceiptModal);
}
if (receiptModal) {
  receiptModal.addEventListener("click", (e) => {
    if (e.target === receiptModal) closeReceiptModal();
  });
}
if (copyReceiptBtn) {
  copyReceiptBtn.addEventListener("click", async () => {
    if (!activeReceiptData || !navigator.clipboard) return;
    const summary = [
      `M-Pesa Receipt: ${activeReceiptData.mpesa_receipt_number || "Pending"}`,
      `Amount: KES ${Number(activeReceiptData.amount || 0).toLocaleString()}`,
      `Phone: ${state.maskPhones ? maskPhone(activeReceiptData.phone_number) : activeReceiptData.phone_number}`,
      activeReceiptData.reference ? `Reference: ${activeReceiptData.reference}` : null,
      `Date: ${formatTime(activeReceiptData.updated_at || activeReceiptData.created_at)}`
    ]
      .filter(Boolean)
      .join("\n");
    try {
      await navigator.clipboard.writeText(summary);
      showInlineStatus(receiptCopyStatus, "success", "Receipt details copied.");
    } catch {
      showInlineStatus(receiptCopyStatus, "error", "Could not copy receipt.");
    }
  });
}
if (printReceiptBtn) {
  printReceiptBtn.addEventListener("click", () => window.print());
}

adminToggleBtn.addEventListener("click", () => {
  setAdminViewVisible(!state.isAdminView);
});
window.addEventListener("popstate", () => {
  if (state.user?.role === "admin") {
    setAdminViewVisible(isAdminPath(), { updateHistory: false });
  }
});
adminRefreshAllBtn.addEventListener("click", loadAdminAll);
adminTabUsers.addEventListener("click", () => setAdminSubTab("users"));
adminTabTx.addEventListener("click", () => setAdminSubTab("tx"));
adminTabShift.addEventListener("click", () => setAdminSubTab("shift"));
adminTabCallbacks.addEventListener("click", () => setAdminSubTab("callbacks"));
adminTabAudit.addEventListener("click", () => setAdminSubTab("audit"));

if (shiftFromDate && shiftToDate) {
  const todayRange = computePresetRange("today");
  shiftFromDate.value = todayRange.from;
  shiftToDate.value = todayRange.to;
  wireDatePresetBar(shiftDatePresets, shiftFromDate, shiftToDate, loadAdminShiftSummary);
}
if (shiftRefreshBtn) {
  shiftRefreshBtn.addEventListener("click", loadAdminShiftSummary);
}
if (adminAuditRefreshBtn) {
  adminAuditRefreshBtn.addEventListener("click", loadAdminAuditLogs);
}
wireDatePresetBar(adminTxDatePresets, adminTxFromDate, adminTxToDate, () => {
  state.adminTxPage = 1;
  loadAdminTransactions();
});

let adminUserDebounce = null;
adminUserSearch.addEventListener("input", () => {
  clearTimeout(adminUserDebounce);
  adminUserDebounce = setTimeout(loadAdminUsers, 220);
});

adminToggleAddUserBtn.addEventListener("click", () => {
  hideInlineStatus(adminAddUserStatus);
  adminAddUserForm.classList.toggle("hidden");
});
adminCancelAddUserBtn.addEventListener("click", () => {
  adminAddUserForm.reset();
  hideInlineStatus(adminAddUserStatus);
  adminAddUserForm.classList.add("hidden");
});

adminAddUserForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  hideInlineStatus(adminAddUserStatus);

  const res = await apiFetch("/api/admin/users", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      full_name: adminNewFullName.value.trim(),
      business_name: adminNewBusiness.value.trim(),
      email: adminNewEmail.value.trim(),
      password: adminNewPassword.value,
      role: adminNewRole.value
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    showInlineStatus(adminAddUserStatus, "error", data.error || "Could not create operator.");
    return;
  }
  adminAddUserForm.reset();
  adminAddUserForm.classList.add("hidden");
  showInlineStatus(adminUsersActionStatus, "success", `Created operator ${data.user.full_name}.`);
  await Promise.all([loadAdminOverview(), loadAdminUsers()]);
});

let adminTxDebounce = null;
adminTxSearch.addEventListener("input", () => {
  clearTimeout(adminTxDebounce);
  adminTxDebounce = setTimeout(() => {
    state.adminTxPage = 1;
    loadAdminTransactions();
  }, 220);
});
adminTxUserFilter.addEventListener("change", () => {
  state.adminTxPage = 1;
  loadAdminTransactions();
});
adminTxStatusFilter.addEventListener("change", () => {
  state.adminTxPage = 1;
  loadAdminTransactions();
});
adminTxRefreshBtn.addEventListener("click", loadAdminTransactions);
adminTxExportBtn.addEventListener("click", () => {
  const params = new URLSearchParams({
    userId: adminTxUserFilter.value || "ALL",
    status: adminTxStatusFilter.value || "ALL",
    q: adminTxSearch.value.trim(),
    from: adminTxFromDate?.value || "",
    to: adminTxToDate?.value || ""
  });
  window.location.href = `/api/admin/transactions/export?${params.toString()}`;
});
adminTxPrevBtn.addEventListener("click", () => {
  if (state.adminTxPage > 1) {
    state.adminTxPage -= 1;
    loadAdminTransactions();
  }
});
adminTxNextBtn.addEventListener("click", () => {
  if (state.adminTxPage < state.adminTxTotalPages) {
    state.adminTxPage += 1;
    loadAdminTransactions();
  }
});
adminCallbacksRefreshBtn.addEventListener("click", loadAdminCallbacks);

closeResetPwModalBtn.addEventListener("click", closeResetPwModal);
cancelResetPwBtn.addEventListener("click", closeResetPwModal);
resetPasswordModal.addEventListener("click", (e) => {
  if (e.target === resetPasswordModal) closeResetPwModal();
});
adminResetPwForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!state.resetPwUserId) return;
  hideInlineStatus(adminResetPwStatus);

  const res = await apiFetch(
    `/api/admin/users/${encodeURIComponent(state.resetPwUserId)}/reset-password`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ new_password: adminResetPwInput.value })
    }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    showInlineStatus(adminResetPwStatus, "error", data.error || "Could not reset password.");
    return;
  }
  closeResetPwModal();
  showInlineStatus(adminUsersActionStatus, "success", "Operator password reset and active sessions cleared.");
});

loadConfig().then(bootstrapSession);
