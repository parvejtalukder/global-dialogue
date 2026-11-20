"use client";

import { useState } from "react";
import { Plus, Users } from "lucide-react";

// Permanent Groups section, rendered ABOVE direct conversations.
const GroupsSection = ({ groups, selectedGroupId, busy, onOpen, onRequestJoin, isSystemAdmin, onCreateGroup, loading, error, onRetry, requestingIds = [], requestError = "" }) => {
  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [rules, setRules] = useState("");
  const [createError, setCreateError] = useState("");

  // Render when there are groups, for system admins (create control), OR when a
  // list error must be surfaced for retry.
  if ((!groups || groups.length === 0) && !isSystemAdmin && !error) return null;

  const submit = async (event) => {
    event.preventDefault();
    setCreateError("");
    if (!name.trim() || !rules.trim()) {
      setCreateError("Name and rules are required.");
      return;
    }
    try {
      await onCreateGroup({ name: name.trim(), description: description.trim(), rules: rules.trim() });
      setName("");
      setDescription("");
      setRules("");
      setShowCreate(false);
    } catch (err) {
      setCreateError(err?.message || "Could not create the group.");
    }
  };

  return (
    <div className="mb-4">
      <div className="mb-2 flex items-center justify-between px-2">
        <p className="text-xs font-semibold uppercase tracking-wider text-slate-400">Groups</p>
        {isSystemAdmin && (
          <button
            type="button"
            onClick={() => setShowCreate((v) => !v)}
            className="flex items-center gap-1 rounded-lg border border-amber-500 px-2 py-0.5 text-[11px] font-semibold text-amber-600 hover:bg-amber-50"
          >
            <Plus className="h-3.5 w-3.5" /> Create group
          </button>
        )}
      </div>

      {error && (
        <div className="mb-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-700" role="alert">
          <p className="font-semibold">Couldn&apos;t load groups</p>
          <p className="mt-0.5">{error}</p>
          <button
            type="button"
            onClick={onRetry}
            disabled={loading}
            className="mt-2 rounded-lg border border-rose-400 px-2.5 py-1 text-[11px] font-semibold text-rose-600 hover:bg-rose-100 disabled:opacity-50"
          >
            {loading ? "Retrying…" : "Retry"}
          </button>
        </div>
      )}

      {requestError && (
        <div className="mb-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-700" role="alert">
          {requestError}
        </div>
      )}

      {isSystemAdmin && showCreate && (
        <form onSubmit={submit} className="mb-2 space-y-2 rounded-xl border border-amber-200 bg-amber-50 p-3">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Group name"
            className="h-9 w-full rounded-lg border border-slate-200 px-2 text-sm"
          />
          <input
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Short description (optional)"
            className="h-9 w-full rounded-lg border border-slate-200 px-2 text-sm"
          />
          <textarea
            value={rules}
            onChange={(e) => setRules(e.target.value)}
            placeholder="Group rules (required)"
            rows={3}
            className="w-full rounded-lg border border-slate-200 px-2 py-1 text-sm"
          />
          {createError && (
            <p className="text-[11px] text-rose-600" role="alert">
              {createError}
            </p>
          )}
          <button
            type="submit"
            disabled={busy}
            className="rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-600 disabled:opacity-50"
          >
            Create
          </button>
        </form>
      )}

      <div className="space-y-1">
        {groups.map((group) => {
          const pending = group.joinRequestStatus === "pending";
          const rejected = group.joinRequestStatus === "rejected";
          const isSelected = selectedGroupId === group._id;
          const canOpen = Boolean(group.membership) || isSystemAdmin;
          const requesting = requestingIds.includes(group._id);
          return (
            <div
              key={group._id}
              className={`flex items-center gap-2 rounded-xl p-3 ${
                isSelected ? "bg-blue-50 ring-1 ring-blue-100" : "hover:bg-slate-50"
              }`}
            >
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-amber-100 to-indigo-100 text-amber-700">
                <Users className="h-5 w-5" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-slate-800">{group.name}</p>
                <p className="text-[11px] text-slate-400">
                  {group.memberCount} member{group.memberCount === 1 ? "" : "s"}
                  {group.meetingEnabled ? " • video meetings" : ""}
                  {group.membership === "groupAdmin" ? " • admin" : isSystemAdmin ? " • system admin" : ""}
                </p>
              </div>
              {canOpen ? (
                <button
                  type="button"
                  onClick={() => onOpen(group)}
                  className="rounded-lg bg-amber-500 px-2.5 py-1 text-xs font-semibold text-white hover:bg-amber-600"
                >
                  Open
                </button>
              ) : pending ? (
                <span className="rounded-lg bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-500">
                  Pending
                </span>
              ) : (
                <button
                  type="button"
                  disabled={busy || requesting}
                  onClick={() => onRequestJoin(group)}
                  className="rounded-lg border border-amber-500 px-2.5 py-1 text-xs font-semibold text-amber-600 hover:bg-amber-50 disabled:opacity-50"
                >
                  {requesting ? "Requesting…" : rejected ? "Re-request" : "Request"}
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};

export default GroupsSection;

