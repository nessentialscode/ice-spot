import {
  requireAdminRole,
  resolveBranchIdentityForProfile,
} from "@/lib/supabase/server-auth";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { BranchAdminView } from "./BranchAdminView";
import { AdminProduct } from "@/types/admin";
import { BranchCatalogStatus, resolveBranchCatalogState } from "./catalog-state";

interface BranchAdminPageProps {
  searchParams?: Promise<{ branchId?: string }>;
}

export default async function BranchAdminPage({ searchParams }: BranchAdminPageProps) {
  // Server-side authentication and role guard: strict branch_admin enforcement
  const { user, profile } = await requireAdminRole(["branch_admin"]);

  const resolvedParams = searchParams ? await searchParams : undefined;
  const resolution = await resolveBranchIdentityForProfile(profile, resolvedParams?.branchId);

  let products: AdminProduct[] = [];
  let catalogStatus: BranchCatalogStatus = "load_error";
  let initialPendingOrder: {
    id: string;
    orderNumber: string;
    status: string;
    totalCrates: number;
    submittedAt: string;
  } | null = null;

  if (resolution.status === "authorized" && resolution.branch) {
    try {
      const supabase = await createServerSupabaseClient();
      const [catalogueResult, pendingResult] = await Promise.allSettled([
        supabase.from("products")
          .select("id, sku, name, description, unit, selling_price, is_active")
          .eq("is_active", true)
          .order("display_order", { ascending: true }),
        supabase.from("orders")
          .select("id, order_number, status, submitted_at, created_at, order_items(requested_quantity)")
          .eq("branch_id", resolution.branch.id)
          .in("status", ["submitted", "under_review"])
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle(),
      ]);

      if (catalogueResult.status === "fulfilled") {
        const { data: dbProducts, error: productsError } = catalogueResult.value;
        const catalogue = resolveBranchCatalogState({ dbProducts, productsError });
        products = catalogue.products;
        catalogStatus = catalogue.status;
        if (productsError) console.warn("[BranchAdminPage] Error fetching factory products:", productsError.message);
      } else {
        console.warn("[BranchAdminPage] Failed to load factory catalogue:", catalogueResult.reason);
      }

      if (pendingResult.status === "rejected" || pendingResult.value.error) {
        console.warn("[BranchAdminPage] Error querying pending order:",
          pendingResult.status === "rejected" ? pendingResult.reason : pendingResult.value.error);
      } else if (pendingResult.value.data) {
        const pending = pendingResult.value.data;
        const totalCrates = (pending.order_items ?? []).reduce(
          (sum, item) => sum + (Number(item.requested_quantity) || 0), 0,
        );
        const submittedDate = new Date(pending.submitted_at || pending.created_at);
        initialPendingOrder = {
          id: pending.id,
          orderNumber: `ORD-2026-${pending.order_number}`,
          status: pending.status,
          totalCrates,
          submittedAt: Number.isNaN(submittedDate.getTime()) ? "Recent" : submittedDate.toLocaleDateString("en-IN", {
            year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
          }),
        };
      }
    } catch (error) {
      console.warn("[BranchAdminPage] Failed to initialize branch data:", error);
    }
  }

  return (
    <BranchAdminView
      userEmail={user.email || undefined}
      userRole={profile.role}
      assignedBranchId={resolution.branch?.id}
      branchStatus={resolution.status}
      assignedBranch={resolution.branch}
      availableBranches={resolution.availableBranches}
      resolutionError={resolution.error}
      initialProducts={products}
      catalogStatus={catalogStatus}
      initialPendingOrder={initialPendingOrder}
    />
  );
}
