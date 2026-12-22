import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import SystemStatusBanner, { describeStatusResult } from "@/components/app/SystemStatusBanner";

// Keyboard and async-status accessibility coverage (#1181).

const opaque = () => Promise.resolve({ type: "opaque", ok: false, status: 0 });
const outage = () => Promise.reject(new TypeError("Failed to fetch"));

function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

describe("SystemStatusBanner keyboard and async status (#1181)", () => {
  let fetchMock;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function renderWithOutage() {
    fetchMock.mockImplementation((url) => (url.includes("horizon") ? outage() : opaque()));
    render(<SystemStatusBanner />);
    await screen.findByText("1 Service Down");
  }

  it("normal path: refresh and details are reachable by Tab in a logical order", async () => {
    const user = userEvent.setup();
    await renderWithOutage();
    await user.tab();
    expect(screen.getByRole("button", { name: "Refresh status" })).toHaveFocus();
    await user.tab();
    const toggle = screen.getByRole("button", { name: "Expand details" });
    expect(toggle).toHaveFocus();
    expect(toggle).toHaveAttribute("aria-controls", "system-status-details");
  });

  it("normal path: Enter and Space toggle details; Escape collapses and returns focus", async () => {
    const user = userEvent.setup();
    await renderWithOutage();
    const toggle = screen.getByRole("button", { name: "Expand details" });
    toggle.focus();

    await user.keyboard("{Enter}");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(document.getElementById("system-status-details")).toBeInTheDocument();

    await user.keyboard(" ");
    expect(toggle).toHaveAttribute("aria-expanded", "false");

    await user.keyboard("{Enter}");
    // Move focus into the panel area, then Escape.
    screen.getByRole("button", { name: "Refresh status" }).focus();
    await user.keyboard("{Escape}");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveFocus();
  });

  it("async status: background polling does not announce; a manual refresh announces progress and result", async () => {
    const user = userEvent.setup();
    await renderWithOutage();
    const region = screen.getByTestId("status-live-region");
    expect(region).toHaveAttribute("role", "status");
    expect(region).toHaveAttribute("aria-live", "polite");
    expect(region).toBeEmptyDOMElement();

    const pending = deferred();
    fetchMock.mockImplementation((url) => (url.includes("horizon") ? pending.promise.then(outage) : opaque()));
    const refresh = screen.getByRole("button", { name: "Refresh status" });
    refresh.focus();
    await user.keyboard("{Enter}");

    expect(region).toHaveTextContent("Checking service status…");
    expect(screen.getByRole("alert")).toHaveAttribute("aria-busy", "true");
    // Focus stays on the button while busy (aria-disabled, not disabled).
    const busy = screen.getByRole("button", { name: "Refreshing status" });
    expect(busy).toHaveFocus();
    expect(busy).toHaveAttribute("aria-disabled", "true");
    expect(busy).not.toBeDisabled();

    await act(async () => pending.resolve());
    await waitFor(() => expect(region).toHaveTextContent("Status refreshed. 1 service down."));
    expect(screen.getByRole("alert")).toHaveAttribute("aria-busy", "false");
    expect(screen.getByRole("button", { name: "Refresh status" })).toHaveFocus();
  });

  it("retry path: repeated Enter while a check is running starts only one check", async () => {
    const user = userEvent.setup();
    await renderWithOutage();
    const callsBefore = fetchMock.mock.calls.length;
    const pending = deferred();
    fetchMock.mockImplementation(() => pending.promise.then(outage));

    screen.getByRole("button", { name: "Refresh status" }).focus();
    await user.keyboard("{Enter}{Enter}{Enter}");
    expect(fetchMock.mock.calls.length - callsBefore).toBe(4); // one round of 4 endpoints

    await act(async () => pending.resolve());
    await waitFor(() =>
      expect(screen.getByTestId("status-live-region")).toHaveTextContent("Status refreshed. 4 services down."),
    );
  });

  it("recovery: when a refresh clears every issue, the result is still announced", async () => {
    const user = userEvent.setup();
    await renderWithOutage();
    fetchMock.mockImplementation(opaque);
    screen.getByRole("button", { name: "Refresh status" }).focus();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(screen.getByTestId("status-live-region")).toHaveTextContent(
        "Status refreshed. All services operational.",
      ),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("failure path: a same-origin non-2xx health response is reported as an outage", async () => {
    fetchMock.mockImplementation((url) =>
      url === "/api/health" ? Promise.resolve({ type: "basic", ok: false, status: 503 }) : opaque(),
    );
    const user = userEvent.setup();
    render(<SystemStatusBanner />);
    await screen.findByText("1 Service Down");
    await user.click(screen.getByRole("button", { name: "Expand details" }));
    expect(screen.getByText("HTTP 503")).toBeInTheDocument();
  });

  it("authorization path: 401/403 from the health endpoint is degraded with a clear reason", async () => {
    fetchMock.mockImplementation((url) =>
      url === "/api/health" ? Promise.resolve({ type: "basic", ok: false, status: 401 }) : opaque(),
    );
    const user = userEvent.setup();
    render(<SystemStatusBanner />);
    await screen.findByText("1 Service Degraded");
    await user.click(screen.getByRole("button", { name: "Expand details" }));
    expect(screen.getByText("Not authorized to check this service")).toBeInTheDocument();

    screen.getByRole("button", { name: "Refresh status" }).focus();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(screen.getByTestId("status-live-region")).toHaveTextContent(
        "Status refreshed. 1 degraded. Some services could not be checked: not authorized.",
      ),
    );
  });
});

describe("describeStatusResult", () => {
  it("summarises outages, degradation, and authorization gaps", () => {
    expect(describeStatusResult([{ status: "operational" }])).toBe("Status refreshed. All services operational.");
    expect(describeStatusResult([{ status: "outage" }, { status: "outage" }, { status: "degraded" }])).toBe(
      "Status refreshed. 2 services down, 1 degraded.",
    );
  });
});
