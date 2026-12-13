"use client";

import { useState, type FormEvent } from "react";
import { useAdmin } from "@/context/AdminContext";
import type { FleetVehicle } from "@/types/admin";

const emptyVehicle = { registrationNumber: "", modelOrType: "", capacity: "", status: "available" as FleetVehicle["status"] };

const statusLabels: Record<FleetVehicle["status"], string> = {
  available: "Available",
  "in-service": "In service",
  maintenance: "Maintenance",
};

export function FleetRegistry() {
  const { fleetVehicles, addFleetVehicle, updateFleetVehicle, deleteFleetVehicle } = useAdmin();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState(emptyVehicle);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState("");

  const resetForm = () => {
    setEditingId(null);
    setForm(emptyVehicle);
    setError("");
  };

  const handleSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const capacityCrates = Number(form.capacity);
    if (!Number.isSafeInteger(capacityCrates) || capacityCrates < 1) {
      setError("Enter a positive whole number of boxes.");
      return;
    }

    setError("");
    setIsSaving(true);
    try {
      const vehicle = { registrationNumber: form.registrationNumber, modelOrType: form.modelOrType, capacityCrates };
      const result = editingId
        ? await updateFleetVehicle(editingId, { ...vehicle, status: form.status })
        : await addFleetVehicle(vehicle);
      if (result.success) resetForm();
      else setError(result.message);
    } finally {
      setIsSaving(false);
    }
  };

  const editVehicle = (vehicle: FleetVehicle) => {
    setEditingId(vehicle.id);
    setForm({
      registrationNumber: vehicle.registrationNumber,
      modelOrType: vehicle.modelOrType,
      capacity: String(vehicle.capacityCrates),
      status: vehicle.status,
    });
    setError("");
  };

  const field = "w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900";

  return (
    <section aria-labelledby="fleet-registry-title" className="space-y-5 rounded-2xl border border-slate-200 bg-white p-5 sm:p-7">
      <div>
        <h2 id="fleet-registry-title" className="text-base font-bold text-slate-900">Fleet Registry</h2>
        <p className="mt-1 text-sm text-slate-600">Delivery Staff can select available vehicles when setting up a trip.</p>
      </div>

      <form onSubmit={handleSave} className="space-y-3 rounded-xl bg-slate-50 p-4">
        <h3 className="text-sm font-bold text-slate-900">{editingId ? "Edit vehicle" : "Add vehicle"}</h3>
        <fieldset disabled={isSaving} className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <label className="space-y-1 text-xs font-semibold text-slate-700">
            <span>Registration number</span>
            <input required className={field} value={form.registrationNumber}
              onChange={(event) => setForm({ ...form, registrationNumber: event.target.value })}
              placeholder="e.g. KL-08-AX-4412" />
          </label>
          <label className="space-y-1 text-xs font-semibold text-slate-700">
            <span>Model or type</span>
            <input required className={field} value={form.modelOrType}
              onChange={(event) => setForm({ ...form, modelOrType: event.target.value })}
              placeholder="e.g. Insulated Reefer Van" />
          </label>
          <label className="space-y-1 text-xs font-semibold text-slate-700">
            <span>Capacity in boxes</span>
            <input required className={field} type="number" min="1" step="1" value={form.capacity}
              onChange={(event) => setForm({ ...form, capacity: event.target.value })} />
          </label>
          {editingId && (
            <label className="space-y-1 text-xs font-semibold text-slate-700">
              <span>Availability</span>
              <select className={field} value={form.status}
                onChange={(event) => setForm({ ...form, status: event.target.value as FleetVehicle["status"] })}>
                {(Object.keys(statusLabels) as FleetVehicle["status"][]).map((status) => (
                  <option key={status} value={status}>{statusLabels[status]}</option>
                ))}
              </select>
            </label>
          )}
        </fieldset>
        {error && <p role="alert" className="text-sm text-rose-700">{error}</p>}
        <div className="flex gap-3">
          <button type="submit" disabled={isSaving} className="admin-primary rounded-xl px-4 py-2 text-sm font-bold disabled:opacity-60">
            {isSaving ? "Saving…" : editingId ? "Save changes" : "Add to fleet"}
          </button>
          {editingId && <button type="button" disabled={isSaving} onClick={resetForm} className="text-sm font-semibold text-slate-700">Cancel</button>}
        </div>
      </form>

      {fleetVehicles.length === 0 ? (
        <p className="text-sm text-slate-600">No vehicles registered.</p>
      ) : (
        <ul className="divide-y divide-slate-100">
          {fleetVehicles.map((vehicle) => (
            <li key={vehicle.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div>
                <p className="text-sm font-bold text-slate-900">{vehicle.registrationNumber}</p>
                <p className="text-sm text-slate-600">{vehicle.modelOrType} · {vehicle.capacityCrates} boxes · {statusLabels[vehicle.status]}</p>
              </div>
              <div className="flex gap-4">
                <button type="button" disabled={isSaving} onClick={() => editVehicle(vehicle)}
                  aria-label={`Edit ${vehicle.registrationNumber}`} className="text-sm font-semibold text-slate-700">Edit</button>
                <button type="button" disabled={isSaving} onClick={async () => {
                  if (!window.confirm(`Remove ${vehicle.registrationNumber} from the fleet registry?`)) return;
                  const result = await deleteFleetVehicle(vehicle.id);
                  if (result.success && editingId === vehicle.id) resetForm();
                }} aria-label={`Remove ${vehicle.registrationNumber}`} className="text-sm font-semibold text-rose-700">Remove</button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
