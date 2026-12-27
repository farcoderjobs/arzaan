"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Button, Input, Select, FormField } from "@/components/ui";
import { PageHeader, Breadcrumbs } from "@/components/layout";
import { success, error } from "@/utils/toast";
import { apiErrorMessage } from "@/lib/api";
import { cn } from "@/utils/classname";

type AttendanceStatus = "absent" | "leave" | "rest" | "holiday";

interface RecordRow {
  dateKey: string;
  status: AttendanceStatus;
  note: string;
}

interface EmployeeAttendance {
  _id: string;
  name: string;
  email: string;
  records: RecordRow[];
  summary: {
    absentDays: number;
    leaveDays: number;
    restDays: number;
    weeklyRestDays: number;
    scheduledDays: number;
    unpaidAbsenceDays: number;
  };
}

interface AttendancePayload {
  period: string;
  days: string[];
  weeklyRestDates: string[];
  policy: { weeklyRestDay: number; allowanceDays: number };
  canManage: boolean;
  branch: { _id: string; name: string };
  branches: Array<{ _id: string; name: string }>;
  employees: EmployeeAttendance[];
}

function currentPeriod(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function AttendanceClient() {
  const [period, setPeriod] = useState(currentPeriod());
  const [branchId, setBranchId] = useState("");
  const [employeeId, setEmployeeId] = useState("");
  const [data, setData] = useState<AttendancePayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [note, setNote] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ period });
      if (branchId) params.set("branchId", branchId);
      if (employeeId) params.set("userId", employeeId);
      const res = await fetch(`/api/attendance?${params}`);
      const body = await res.json();
      if (!res.ok) {
        error("Error", apiErrorMessage(body, "Failed to load attendance"));
        return;
      }
      setData(body as AttendancePayload);
      if (!branchId && body.branch?._id) setBranchId(body.branch._id);
    } catch {
      error("Error", "Failed to load attendance");
    } finally {
      setLoading(false);
    }
  }, [period, branchId, employeeId]);

  useEffect(() => {
    void (async () => {
      await load();
    })();
  }, [load]);

  // Show every employee returned by the API (optionally filtered by the selector).
  const employees = useMemo(() => data?.employees ?? [], [data]);
  const visibleEmployees = useMemo(
    () => (employeeId ? employees.filter((e) => e._id === employeeId) : employees),
    [employees, employeeId]
  );

  const mark = async (target: EmployeeAttendance, dateKey: string, status: AttendanceStatus | "present") => {
    const key = `${target._id}:${dateKey}`;
    setSavingKey(key);
    try {
      const res =
        status === "present"
          ? await fetch("/api/attendance", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ action: "clear", userId: target._id, date: dateKey }),
            })
          : await fetch("/api/attendance", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ action: "mark", userId: target._id, date: dateKey, status, note }),
            });
      const body = await res.json();
      if (!res.ok) {
        error("Error", apiErrorMessage(body, "Failed to save attendance"));
        return;
      }
      success("Saved", typeof body?.message === "string" ? body.message : "Attendance saved");
      setNote("");
      await load();
    } catch {
      error("Error", "Failed to save attendance");
    } finally {
      setSavingKey(null);
    }
  };

  return (
    <div className="mx-auto max-w-6xl">
      <Breadcrumbs items={[{ label: "Attendance" }]} />
      <PageHeader
        title="Attendance"
        description="All employees of the shop for the selected month. Present by default; every change is audited."
        actions={
          <Button variant="secondary" onClick={() => void load()} loading={loading}>
            Refresh
          </Button>
        }
      />

      <div className="mb-6 grid gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:grid-cols-2 lg:grid-cols-4">
        <FormField label="Month">
          <Input type="month" value={period} onChange={(e) => setPeriod(e.target.value)} />
        </FormField>
        <FormField label="Shop">
          <Select
            value={branchId}
            onChange={(v) => {
              setBranchId(v);
              setEmployeeId("");
            }}
            options={(data?.branches ?? []).map((b) => ({ value: b._id, label: b.name }))}
          />
        </FormField>
        <FormField label="Employee">
          <Select
            value={employeeId}
            onChange={setEmployeeId}
            options={[
              { value: "", label: `All employees (${employees.length})` },
              ...employees.map((e) => ({ value: e._id, label: e.name })),
            ]}
          />
        </FormField>
        <FormField label="Note for the next change">
          <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. sick, informed by phone" />
        </FormField>
      </div>

      {data ? (
        <p className="mb-4 text-sm text-slate-600">
          Weekly rest day: <strong>{WEEKDAYS[data.policy.weeklyRestDay]}</strong> · Non-penalty absence allowance:{" "}
          <strong>{data.policy.allowanceDays} days</strong> · Employees shown: <strong>{visibleEmployees.length}</strong>
        </p>
      ) : null}

      {loading && !data ? (
        <div className="h-64 animate-pulse rounded-xl bg-slate-100" />
      ) : visibleEmployees.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-400">
          No employees found for this shop.
        </div>
      ) : (
        <div className="space-y-8">
          {visibleEmployees.map((employee) => {
            const recordMap = new Map<string, RecordRow>();
            for (const record of employee.records) recordMap.set(record.dateKey, record);
            return (
              <section key={employee._id} className="rounded-xl border border-slate-200 bg-white p-4" data-testid={`attendance-employee-${employee._id}`}>
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-base font-semibold text-slate-900">{employee.name}</h2>
                    <p className="text-xs text-slate-500">{employee.email}</p>
                  </div>
                  <div className="flex flex-wrap gap-2 text-xs">
                    <span className="rounded-full bg-red-50 px-2 py-1 font-medium text-red-700">Absent {employee.summary.absentDays}</span>
                    <span className="rounded-full bg-blue-50 px-2 py-1 font-medium text-blue-700">Leave {employee.summary.leaveDays}</span>
                    <span className="rounded-full bg-slate-100 px-2 py-1 font-medium text-slate-600">Scheduled {employee.summary.scheduledDays}</span>
                    <span className="rounded-full bg-amber-50 px-2 py-1 font-medium text-amber-700">Penalized {employee.summary.unpaidAbsenceDays}</span>
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-sm">
                    <thead>
                      <tr className="border-b border-slate-200 text-left text-xs uppercase text-slate-500">
                        <th className="px-3 py-2">Date</th>
                        <th className="px-3 py-2">Status</th>
                        <th className="px-3 py-2">Note</th>
                        <th className="px-3 py-2 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {(data?.days ?? []).map((dateKey) => {
                        const record = recordMap.get(dateKey);
                        const status = record?.status ?? "present";
                        const date = new Date(`${dateKey}T00:00:00`);
                        const isWeeklyRest = data?.weeklyRestDates.includes(dateKey);
                        const key = `${employee._id}:${dateKey}`;
                        return (
                          <tr key={dateKey}>
                            <td className="px-3 py-2 font-mono text-xs">
                              {dateKey}
                              <span className="ms-2 text-slate-400">{WEEKDAYS[date.getDay()]}</span>
                              {isWeeklyRest ? <span className="ms-2 text-xs text-slate-400">weekly rest</span> : null}
                            </td>
                            <td className="px-3 py-2">
                              <span
                                className={cn(
                                  "rounded-full px-2 py-0.5 text-xs font-medium",
                                  status === "present"
                                    ? "bg-emerald-100 text-emerald-700"
                                    : status === "absent"
                                      ? "bg-red-100 text-red-700"
                                      : status === "leave"
                                        ? "bg-blue-100 text-blue-700"
                                        : "bg-slate-200 text-slate-700"
                                )}
                              >
                                {status}
                              </span>
                            </td>
                            <td className="px-3 py-2 text-xs text-slate-500">{record?.note || "—"}</td>
                            <td className="px-3 py-2">
                              <div className="flex flex-wrap justify-end gap-1">
                                {data?.canManage ? (
                                  <>
                                    <Button size="sm" variant="secondary" disabled={savingKey === key} onClick={() => void mark(employee, dateKey, "absent")}>
                                      Absent
                                    </Button>
                                    <Button size="sm" variant="secondary" disabled={savingKey === key} onClick={() => void mark(employee, dateKey, "leave")}>
                                      Leave
                                    </Button>
                                    <Button size="sm" variant="ghost" disabled={savingKey === key || status === "present"} onClick={() => void mark(employee, dateKey, "present")}>
                                      Present
                                    </Button>
                                  </>
                                ) : (
                                  <span className="text-xs text-slate-400">read-only</span>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
