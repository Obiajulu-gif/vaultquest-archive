"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle,
  XCircle,
  ChevronDown,
  ChevronUp,
  RefreshCw,
} from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";

const ENDPOINTS = [
  {
    id: "stellar-horizon",
    name: "Stellar Horizon API",
    url: "https://horizon.stellar.org",
  },
  {
    id: "stellar-rpc",
    name: "Stellar RPC",
    url: "https://soroban-testnet.stellar.org",
  },
  {
    id: "avalanche-rpc",
    name: "Avalanche RPC",
    url: "https://api.avax.network",
  },
  { id: "backend-api", name: "VaultQuest Backend", url: "/api/health" },
];

const STATUS_SEVERITY = {
  operational: { color: "emerald", icon: CheckCircle, label: "Operational" },
  degraded: { color: "amber", icon: AlertTriangle, label: "Degraded" },
  outage: { color: "red", icon: XCircle, label: "Outage" },
};

/**
 * Text for the polite status region after a manual refresh (#1181).
 * Background polling does not announce, so screen readers are not
 * interrupted every minute.
 */
export function describeStatusResult(results) {
  const down = results.filter((s) => s.status === "outage").length;
  const degraded = results.filter((s) => s.status === "degraded").length;
  const unauthorized = results.filter((s) => s.unauthorized).length;
  if (down === 0 && degraded === 0) return "Status refreshed. All services operational.";
  const parts = [];
  if (down) parts.push(`${down} service${down > 1 ? "s" : ""} down`);
  if (degraded) parts.push(`${degraded} degraded`);
  let text = `Status refreshed. ${parts.join(", ")}.`;
  if (unauthorized) text += " Some services could not be checked: not authorized.";
  return text;
}

export default function SystemStatusBanner() {
  const [services, setServices] = useState([]);
  const [expanded, setExpanded] = useState(false);
  const [lastCheck, setLastCheck] = useState(null);
  const [checking, setChecking] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const checkingRef = useRef(false);
  const toggleRef = useRef(null);

  const checkServiceHealth = async (endpoint) => {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);

      const response = await fetch(endpoint.url, {
        method: "HEAD",
        signal: controller.signal,
        mode: "no-cors",
      });

      clearTimeout(timeoutId);
      // Cross-origin no-cors responses are opaque and carry no status; only
      // same-origin responses (e.g. /api/health) can be checked further.
      if (response && response.type !== "opaque" && response.ok === false) {
        if (response.status === 401 || response.status === 403) {
          return {
            ...endpoint,
            status: "degraded",
            unauthorized: true,
            error: "Not authorized to check this service",
          };
        }
        return { ...endpoint, status: "outage", error: `HTTP ${response.status}` };
      }
      return { ...endpoint, status: "operational", latency: Date.now() };
    } catch (error) {
      if (error.name === "AbortError") {
        return { ...endpoint, status: "degraded", error: "Timeout" };
      }
      return { ...endpoint, status: "outage", error: error.message };
    }
  };

  const checkAllServices = useCallback(async ({ announce = false } = {}) => {
    // Ignore re-entry (double Enter, key repeat) while a check is running.
    if (checkingRef.current) return;
    checkingRef.current = true;
    setChecking(true);
    if (announce) setAnnouncement("Checking service status…");
    try {
      const results = await Promise.all(ENDPOINTS.map(checkServiceHealth));
      setServices(results);
      setLastCheck(new Date());
      if (announce) setAnnouncement(describeStatusResult(results));
    } catch {
      if (announce) setAnnouncement("Status check failed. Try again.");
    } finally {
      checkingRef.current = false;
      setChecking(false);
    }
  }, []);

  const collapseOnEscape = useCallback(
    (e) => {
      if (e.key === "Escape" && expanded) {
        e.preventDefault();
        setExpanded(false);
        toggleRef.current?.focus();
      }
    },
    [expanded],
  );

  useEffect(() => {
    checkAllServices();
    const interval = setInterval(checkAllServices, 60000); // Check every minute
    return () => clearInterval(interval);
  }, [checkAllServices]);

  const hasIssues = services.some((s) => s.status !== "operational");
  const criticalIssues = services.filter((s) => s.status === "outage").length;
  const degradedIssues = services.filter((s) => s.status === "degraded").length;

  const liveRegion = (
    <div className="sr-only" role="status" aria-live="polite" aria-atomic="true" data-testid="status-live-region">
      {announcement}
    </div>
  );

  // Keep the status region mounted after a manual refresh clears all issues,
  // so "All services operational" is still announced.
  if (!hasIssues) return announcement ? liveRegion : null;

  const severity = criticalIssues > 0 ? "outage" : "degraded";
  const severityConfig = STATUS_SEVERITY[severity];

  return (
    <div
      role="alert"
      aria-live="assertive"
      aria-busy={checking ? "true" : "false"}
      onKeyDown={collapseOnEscape}
      className={`vq-glass mb-6 border-${severityConfig.color}-500/40 bg-${severityConfig.color}-500/10`}
    >
      {liveRegion}
      <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-3">
          <span
            className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-${severityConfig.color}-500/20 text-${severityConfig.color}-400 ring-2 ring-${severityConfig.color}-400/30`}
          >
            <severityConfig.icon className="h-5 w-5" aria-hidden="true" />
          </span>
          <div className="flex-1">
            <h2 className="text-sm font-semibold text-vault-text">
              {criticalIssues > 0
                ? `${criticalIssues} Service${criticalIssues > 1 ? "s" : ""} Down`
                : `${degradedIssues} Service${degradedIssues > 1 ? "s" : ""} Degraded`}
            </h2>
            <p className="mt-0.5 text-sm text-vault-muted">
              {criticalIssues > 0
                ? "Some blockchain nodes or APIs are experiencing outages. Transactions may fail."
                : "Network performance is degraded. You may experience slower response times."}
            </p>
            {lastCheck && (
              <p className="mt-1 text-xs text-vault-muted">
                Last checked: {lastCheck.toLocaleTimeString()}
              </p>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => checkAllServices({ announce: true })}
            // aria-disabled (not disabled) keeps keyboard focus on the button
            // while the check runs; re-entry is blocked in checkAllServices.
            aria-disabled={checking ? "true" : "false"}
            className="vq-btn-ghost h-9 px-3 aria-disabled:opacity-60"
            aria-label={checking ? "Refreshing status" : "Refresh status"}
          >
            <RefreshCw
              className={`h-4 w-4 ${checking ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
          </button>
          <button
            type="button"
            ref={toggleRef}
            onClick={() => setExpanded(!expanded)}
            className="vq-btn-ghost h-9 px-3"
            aria-expanded={expanded}
            aria-controls="system-status-details"
            aria-label={expanded ? "Collapse details" : "Expand details"}
          >
            {expanded ? (
              <ChevronUp className="h-4 w-4" aria-hidden="true" />
            ) : (
              <ChevronDown className="h-4 w-4" aria-hidden="true" />
            )}
            <span className="ml-1 text-xs">Details</span>
          </button>
        </div>
      </div>

      <AnimatePresence>
        {expanded && (
          <motion.div
            id="system-status-details"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.3, ease: [0.4, 0, 0.2, 1] }}
            className="overflow-hidden border-t border-vault-border"
          >
            <div className="space-y-2 p-4">
              {services.map((service) => {
                const statusConfig = STATUS_SEVERITY[service.status];
                return (
                  <div
                    key={service.id}
                    className="flex items-center justify-between rounded-lg border border-vault-border bg-vault-surface/40 p-3"
                  >
                    <div className="flex items-center gap-3">
                      <statusConfig.icon
                        className={`h-4 w-4 text-${statusConfig.color}-500`}
                        aria-hidden="true"
                      />
                      <div>
                        <p className="text-sm font-medium text-vault-text">
                          {service.name}
                        </p>
                        <p className="text-xs text-vault-muted">
                          {service.url}
                        </p>
                      </div>
                    </div>
                    <div className="text-right">
                      <span
                        className={`inline-flex items-center rounded-full px-2 py-1 text-xs font-medium bg-${statusConfig.color}-500/15 text-${statusConfig.color}-600 dark:text-${statusConfig.color}-400`}
                      >
                        {statusConfig.label}
                      </span>
                      {service.error && (
                        <p className="mt-1 text-xs text-vault-muted">
                          {service.error}
                        </p>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
