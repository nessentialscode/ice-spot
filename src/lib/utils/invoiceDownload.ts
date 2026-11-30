import { Invoice } from "@/types/admin";

/**
 * Generates an authoritative, self-contained printable HTML document
 * for the given invoice and triggers a browser download.
 */
export function downloadInvoiceDocument(
  invoice: Invoice,
  shipmentNumber?: string
): void {
  if (typeof window === "undefined" || !invoice) return;

  const formattedDate = new Date(invoice.invoiceDate).toLocaleDateString("en-IN", {
    year: "numeric",
    month: "long",
    day: "numeric",
  });

  const subtotalFormatted = Number(invoice.subtotal).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  const grandTotalFormatted = Number((invoice as any).grand_total || invoice.grandTotal).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  const taxAmountFormatted = Number(invoice.taxAmount || 0).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  const itemsHtml = invoice.items
    .map((item, index) => {
      const crates = Math.floor(item.quantity / 10);
      const sticks = item.quantity;
      const unitPrice = Number(item.unitPrice).toLocaleString("en-IN", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
      const lineTotal = Number(item.lineTotal).toLocaleString("en-IN", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });

      return `
        <tr style="border-bottom: 1px solid #e2e8f0;">
          <td style="padding: 10px 12px; font-weight: 600; color: #1e293b;">${index + 1}</td>
          <td style="padding: 10px 12px;">
            <div style="font-weight: 700; color: #0f172a;">${item.productName}</div>
            <div style="font-size: 11px; color: #64748b; font-family: monospace;">${item.sku} &bull; 10 Sticks/Crate</div>
          </td>
          <td style="padding: 10px 12px; text-align: center; font-weight: 700; color: #334155;">
            ${crates} Crates (${sticks} sticks)
          </td>
          <td style="padding: 10px 12px; text-align: right; color: #334155; font-family: monospace;">
            ₹${unitPrice}
          </td>
          <td style="padding: 10px 12px; text-align: right; font-weight: 700; color: #0f172a; font-family: monospace;">
            ₹${lineTotal}
          </td>
        </tr>
      `;
    })
    .join("");

  const htmlContent = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Invoice ${invoice.invoiceNumber} — Ice Spot Enterprises</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      color: #0f172a;
      background: #f8fafc;
      padding: 30px;
    }
    .invoice-card {
      max-width: 800px;
      margin: 0 auto;
      background: #ffffff;
      border: 1px solid #cbd5e1;
      border-radius: 16px;
      padding: 40px;
      box-shadow: 0 4px 20px rgba(0,0,0,0.06);
    }
    .header {
      display: flex;
      justify-content: space-between;
      border-bottom: 2px solid #0f172a;
      padding-bottom: 24px;
      margin-bottom: 24px;
    }
    .badge {
      display: inline-block;
      font-size: 10px;
      font-weight: 800;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      padding: 4px 8px;
      border-radius: 6px;
      background: #fef3c7;
      color: #92400e;
      border: 1px solid #fde68a;
      margin-bottom: 6px;
    }
    .company-title {
      font-size: 24px;
      font-weight: 900;
      color: #6d0c27;
      letter-spacing: -0.5px;
    }
    .company-sub {
      font-size: 12px;
      font-weight: 600;
      color: #475569;
      margin-top: 4px;
    }
    .company-meta {
      font-size: 11px;
      color: #64748b;
      margin-top: 4px;
      line-height: 1.5;
    }
    .inv-details {
      text-align: right;
    }
    .inv-num {
      display: inline-block;
      background: #f1f5f9;
      border: 1px solid #cbd5e1;
      border-radius: 8px;
      padding: 6px 12px;
      font-family: monospace;
      font-size: 14px;
      font-weight: 800;
      color: #0f172a;
    }
    .meta-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 20px;
      padding: 16px 20px;
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 12px;
      margin-bottom: 24px;
      font-size: 12px;
    }
    .meta-col strong {
      color: #0f172a;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
      margin-bottom: 24px;
    }
    thead th {
      background: #f8fafc;
      border-bottom: 2px solid #cbd5e1;
      padding: 10px 12px;
      font-weight: 800;
      text-transform: uppercase;
      font-size: 10px;
      color: #475569;
      letter-spacing: 0.05em;
    }
    .totals-area {
      display: flex;
      justify-content: flex-end;
      margin-bottom: 24px;
    }
    .totals-table {
      width: 320px;
    }
    .totals-table td {
      padding: 6px 12px;
      font-size: 12px;
    }
    .totals-table tr.grand-total {
      border-top: 2px solid #0f172a;
      font-size: 14px;
      font-weight: 900;
      color: #0f172a;
    }
    .footer {
      border-top: 1px solid #e2e8f0;
      padding-top: 20px;
      font-size: 11px;
      color: #64748b;
      text-align: center;
      line-height: 1.5;
    }
    @media print {
      body { background: #ffffff; padding: 0; }
      .invoice-card { border: none; box-shadow: none; padding: 0; max-width: 100%; }
      .no-print { display: none !important; }
    }
  </style>
</head>
<body>
  <div class="no-print" style="text-align: center; margin-bottom: 20px;">
    <button onclick="window.print()" style="padding: 10px 20px; background: #d83162; color: #fff; border: none; border-radius: 10px; font-weight: 700; cursor: pointer; font-size: 13px;">
      Print / Save as PDF
    </button>
  </div>

  <div class="invoice-card">
    <div class="header">
      <div>
        <span class="badge">Commercial Dispatch Invoice</span>
        <div class="company-title">ICE SPOT ENTERPRISES</div>
        <div class="company-sub">Varavoor Central Production &amp; Cold-Chain Distribution Hub</div>
        <div class="company-meta">
          Varavoor, Wadakkanchery, Thrissur District, Kerala — 680585<br>
          Phone: +91 94470 00000 &bull; Email: accounts@icespot.com
        </div>
      </div>
      <div class="inv-details">
        <div class="inv-num">${invoice.invoiceNumber}</div>
        <div style="font-size: 12px; color: #475569; margin-top: 8px;">
          <div>Date: <strong>${formattedDate}</strong></div>
          <div>Order Ref: <strong>#${invoice.orderNumber}</strong></div>
          ${shipmentNumber ? `<div>Shipment: <strong>#${shipmentNumber}</strong></div>` : ""}
          <div style="margin-top: 4px;">Status: <strong style="text-transform: uppercase;">${invoice.status}</strong></div>
        </div>
      </div>
    </div>

    <div class="meta-grid">
      <div class="meta-col">
        <div style="font-size: 10px; text-transform: uppercase; font-weight: 800; color: #64748b; margin-bottom: 4px;">Billed To / Destination Branch</div>
        <div style="font-size: 13px; font-weight: 800; color: #0f172a;">${invoice.branchName}</div>
        ${invoice.branchCode ? `<div>Branch Code: <strong>${invoice.branchCode}</strong></div>` : ""}
        <div>${invoice.branchAddress || "Kerala, India"}</div>
        ${invoice.branchPhone ? `<div>Contact: ${invoice.branchPhone}</div>` : ""}
      </div>
      <div class="meta-col">
        <div style="font-size: 10px; text-transform: uppercase; font-weight: 800; color: #64748b; margin-bottom: 4px;">Logistics &amp; Dispatch Details</div>
        <div>Origin: <strong>Varavoor Central Factory</strong></div>
        ${shipmentNumber ? `<div>Manifest: <strong>#${shipmentNumber}</strong></div>` : ""}
        <div>Transport: <strong>Reefer Cold-Chain (-18.4&deg;C Verified)</strong></div>
        <div>Terms: <strong>Authoritative Franchise Replenishment</strong></div>
      </div>
    </div>

    <table>
      <thead>
        <tr>
          <th style="width: 40px;">#</th>
          <th>Flavour / Item Description</th>
          <th style="text-align: center;">Quantity Dispatched</th>
          <th style="text-align: right;">Unit Price (₹)</th>
          <th style="text-align: right;">Total Amount (₹)</th>
        </tr>
      </thead>
      <tbody>
        ${itemsHtml}
      </tbody>
    </table>

    <div class="totals-area">
      <table class="totals-table">
        <tr>
          <td style="color: #64748b; font-weight: 600;">Subtotal:</td>
          <td style="text-align: right; font-weight: 700; color: #0f172a; font-family: monospace;">₹${subtotalFormatted}</td>
        </tr>
        <tr>
          <td style="color: #64748b; font-weight: 600;">GST / Tax:</td>
          <td style="text-align: right; font-weight: 700; color: #0f172a; font-family: monospace;">₹${taxAmountFormatted}</td>
        </tr>
        <tr class="grand-total">
          <td>Grand Total:</td>
          <td style="text-align: right; color: #6d0c27; font-family: monospace;">₹${grandTotalFormatted}</td>
        </tr>
      </table>
    </div>

    <div class="footer">
      This is a computer-generated commercial dispatch invoice issued by Ice Spot Central Logistics, Varavoor.<br>
      Authorized Cold-Chain Transportation &bull; All handcrafted sticks maintained at &le; -18&deg;C.
    </div>
  </div>
</body>
</html>`;

  const blob = new Blob([htmlContent], { type: "text/html" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${invoice.invoiceNumber}.html`;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

