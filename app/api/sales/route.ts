import {NextResponse} from "next/server"; import { requireTenant } from "@/lib/tenant"; import {apiError, httpError, readJson} from "@/lib/api-error"; import { fromPaisa, parseAmount, toPaisa } from "@/lib/money"; import {canSeeCost, redactSaleForRole} from "@/lib/authz"; import type {Prisma} from "@prisma/client";
import { getPharmacyProfile } from "@/lib/pharmacy-profile";
import { formatInvoiceNo, nextDocNumber } from "@/lib/doc-sequence";
import { billOf, priceBillItems, saleItemRows } from "@/lib/sale-bill";
import { saleVatFields } from "@/lib/vat";

export async function GET(req: Request) {
  try {
  const session = await requireTenant({ perm: ["salesHistory", "view"] });
  const db = session.db;
  const admin = canSeeCost(session);
  const { searchParams } = new URL(req.url);
  const q = searchParams.get("q") ?? "";
  const from = searchParams.get("from");
  const to = searchParams.get("to");
  const sales = await db.sale.findMany({
    where: {
      AND: [
        q ? { OR: [{ invoiceNo: { contains: q, mode: "insensitive" } }, { customer: { name: { contains: q, mode: "insensitive" } } }] } : {},
        from ? { saleDate: { gte: new Date(from) } } : {},
        to ? { saleDate: { lte: new Date(to + "T23:59:59") } } : {},
      ],
    },
    include: { customer: true, cashier: { select: { id: true, name: true } }, items: true },
    orderBy: { id: "desc" },
    take: 200,
  });
  // Sales History is reachable by Cashiers, so each item's purchaseRate (cost) must
  // never leave the API for a non-admin session — this is the server-side enforcement
  // point, not a UI-only hide.
  const safe = sales.map((s) => redactSaleForRole(s, admin));
  return NextResponse.json(safe);
  } catch (e) {
    return apiError(e);
  }
}

export async function POST(req:Request){
 try{
 const session=await requireTenant({ perm: ["billing", "add"] }); const db=session.db;
 const b=await readJson(req);
 // ---- input checks (before any write)
 if(!Array.isArray(b.items)||b.items.length===0) throw httpError(400,"Add at least one item to the bill");
 if(b.items.length>500) throw httpError(400,"Too many lines on one bill");
 for(const i of b.items){ const q=Number(i?.quantity); if(!Number.isInteger(q)||q<=0) throw httpError(400,"Quantity must be a whole number greater than zero"); }
 const discountIn=parseAmount(b.discount??0,"Discount",{allowZero:true});
 const paidIn=b.paid===undefined||b.paid===null||b.paid===""?null:parseAmount(b.paid,"Amount paid",{allowZero:true});
 if(b.paymentMethod!==undefined&&!["CASH","CARD","BANK","WALLET"].includes(b.paymentMethod)) throw httpError(400,"Unknown payment method");
 const idempotencyKey=typeof b.idempotencyKey==="string"&&b.idempotencyKey.trim().length>=8?b.idempotencyKey.trim().slice(0,100):null;
 // A double click / retried request with the same key returns the bill already saved.
 if(idempotencyKey){
   const replay=await db.sale.findFirst({where:{idempotencyKey},include:{items:{include:{medicine:true,batch:true}},cashier: { select: { id: true, name: true } },customer:true}});
   if(replay) return NextResponse.json(redactSaleForRole({...replay,replayed:true},canSeeCost(session)),{status:200});
 }
 // Two cashiers completing a sale at almost the same instant could both read the same
 // "last sale" and compute the same invoice number; Postgres' unique constraint on
 // Sale.invoiceNo then rejects the second one. Rather than surface that as a failed
 // sale the cashier has to redo, retry a few times with a freshly-read invoice number.
 let result: any;
 let lastError: any;
 for (let attempt = 0; attempt < 5; attempt++) {
   try {
     result = await db.$transaction(async (tx: Prisma.TransactionClient)=>{
   const pharmacyId=session.pharmacyId;
   // A customer from another pharmacy simply does not exist for this pharmacy.
   if(b.customerId && !(await tx.customer.findFirst({where:{id:Number(b.customerId)},select:{id:true}}))) throw httpError(404,"Customer not found");
   const settings=await getPharmacyProfile(tx,pharmacyId);
   // Next number of this pharmacy's own INV series (locked until this transaction ends).
   const invoiceNo=formatInvoiceNo(await nextDocNumber(tx,pharmacyId,"INV"));
   // RC3: price + VAT computed in paisa by lib/vat.ts (discount before VAT, VAT-exempt items,
   // VAT-inclusive / exclusive pricing, one rounding per bill); stock moves only after every check passed.
   if(b.applyVat!==undefined && typeof b.applyVat!=="boolean") throw httpError(400,"applyVat must be true or false");
   const priced=await priceBillItems(tx,b.items.map((i:any)=>({medicineId:Number(i.medicineId),batchId:i.batchId?Number(i.batchId):null,quantity:Number(i.quantity)})),{allowExpiredSales:!!settings?.allowExpiredSales,enforceMrpCeiling:settings?.enforceMrpCeiling??true,vatApplies:b.applyVat!==false&&(settings?.vatRate??0)>0,unclassifiedVatRule:settings?.unclassifiedVatRule??"BLOCK"});
   const bill=billOf(priced,{discount:discountIn,vatRate:settings?.vatRate??0,mode:settings?.vatPricingMode??"EXCLUSIVE",applyVat:b.applyVat!==false});
   const customerIdForStock=b.customerId?Number(b.customerId):undefined;
   for(const l of priced){
     const updatedBatch=await tx.medicineBatch.update({where:{id:l.batchId},data:{quantity:{decrement:l.quantity}}});
     if(updatedBatch.quantity<0) throw httpError(400,`Insufficient stock for ${l.medicineName}`);
     await tx.stockTransaction.create({data:{pharmacyId,medicineId:l.medicineId,batchId:l.batchId,type:"SALE",quantity:-l.quantity,quantityOut:l.quantity,balanceAfter:updatedBatch.quantity,reference:invoiceNo,customerId:customerIdForStock,userId:session.id}});
   }
   const items=saleItemRows(pharmacyId,priced,bill);
   const vatFields=saleVatFields(bill);
   const {subtotal,discount,tax,total}=vatFields;
   const paid=paidIn??total;
   const customerId=customerIdForStock;
   if(toPaisa(paid)<toPaisa(total)){
     // Credit ("udhaar") sale — only allowed against a known customer, who is billed the shortfall.
     if(!customerId) throw new Error("Select a customer to record a credit (udhaar) sale — amount paid is less than total");
     await tx.customer.update({where:{id:customerId},data:{dueAmount:{increment:fromPaisa(toPaisa(total)-toPaisa(paid))}}});
     const cd=await tx.customer.findUniqueOrThrow({where:{id:customerId},select:{dueAmount:true}}); if(fromPaisa(toPaisa(cd.dueAmount))!==cd.dueAmount) await tx.customer.update({where:{id:customerId},data:{dueAmount:fromPaisa(toPaisa(cd.dueAmount))}});
   }
   const change=toPaisa(paid)>toPaisa(total)?fromPaisa(toPaisa(paid)-toPaisa(total)):0;
   return tx.sale.create({data:{pharmacyId,invoiceNo,cashierId:session.id,customerId,...vatFields,subtotal,discount,tax,total,paid,change,paymentMethod:b.paymentMethod??"CASH",idempotencyKey,items:{create:items}} ,include:{items:{include:{medicine:true,batch:true}},cashier: { select: { id: true, name: true } },customer:true}});
 });
     break; // transaction succeeded
   } catch (e: any) {
     const isInvoiceCollision = e?.code === "P2002" && e?.meta?.target?.includes?.("invoiceNo");
     // Same idempotency key saved by a parallel request: return that bill.
     if (e?.code === "P2002" && idempotencyKey) {
       const replay = await db.sale.findFirst({ where: { idempotencyKey }, include: { items: { include: { medicine: true, batch: true } }, cashier: { select: { id: true, name: true } }, customer: true } });
       if (replay) return NextResponse.json(redactSaleForRole({ ...replay, replayed: true }, canSeeCost(session)), { status: 200 });
     }
     if (!isInvoiceCollision) throw e;
     lastError = e; // try again with a freshly-read invoice number
   }
 }
 if (!result) throw lastError ?? new Error("Could not generate a unique invoice number — please try again.");
 // The just-created sale is handed straight back to whoever posted it — a Cashier
 // creating the sale must not see item.purchaseRate in that response either.
 const admin=canSeeCost(session);
 return NextResponse.json(redactSaleForRole(result,admin),{status:201});
 }catch(e){return apiError(e);}
}