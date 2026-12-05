import {NextResponse} from "next/server"; import { requireTenant } from "@/lib/tenant"; import {apiError, httpError, readJson} from "@/lib/api-error"; import { fromPaisa, parseAmount, toPaisa } from "@/lib/money"; import {canSeeCost, redactSaleForRole} from "@/lib/authz"; import type {Prisma} from "@prisma/client";
import { getPharmacyProfile } from "@/lib/pharmacy-profile";
import { formatInvoiceNo, nextDocNumber } from "@/lib/doc-sequence";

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
   let subtotal=0; const items:any[]=[];
   for(const i of b.items){
     const med=await tx.medicine.findUnique({where:{id:Number(i.medicineId)},include:{batches:true}});
     if(!med) throw new Error("Medicine not found");
     if(!med.isActive) throw httpError(409,`${med.name} is archived and cannot be sold`);
     let batch=i.batchId?med.batches.find(x=>x.id===Number(i.batchId)):med.batches.filter(x=>x.quantity>0).sort((a,c)=>a.expiryDate.getTime()-c.expiryDate.getTime())[0];
     if(!batch) throw new Error(`No stock for ${med.name}`);
     if(batch.expiryDate < new Date() && !settings?.allowExpiredSales) throw new Error(`Expired batch cannot be sold: ${batch.batchNumber}`);
     const q=Number(i.quantity); if(q<=0 || batch.quantity<q) throw new Error(`Insufficient stock for ${med.name}`);
     const amount=q*batch.sellingRate; subtotal+=amount;
     const updatedBatch=await tx.medicineBatch.update({where:{id:batch.id},data:{quantity:{decrement:q}}});
     await tx.stockTransaction.create({data:{pharmacyId,medicineId:med.id,batchId:batch.id,type:"SALE",quantity:-q,quantityOut:q,balanceAfter:updatedBatch.quantity,reference:invoiceNo,customerId:b.customerId?Number(b.customerId):undefined,userId:session.id}});
     items.push({pharmacyId,medicineId:med.id,batchId:batch.id,quantity:q,sellingRate:batch.sellingRate,purchaseRate:batch.purchaseRate,amount});
   }
   // VAT is optional per bill: applyVat=false sells without VAT; when not sent, the pharmacy's VAT rate applies (unchanged behaviour).
   if(b.applyVat!==undefined && typeof b.applyVat!=="boolean") throw new Error("applyVat must be true or false");
   const discount=discountIn;
   if(toPaisa(discount)>toPaisa(subtotal)) throw httpError(400,`Discount (${discount.toFixed(2)}) cannot be more than the bill subtotal (${subtotal.toFixed(2)})`);
   const vatRate=b.applyVat===false?0:(settings?.vatRate??0), tax=Math.round((subtotal-discount)*vatRate)/100, total=fromPaisa(toPaisa(subtotal)-toPaisa(discount)+toPaisa(tax)), paid=paidIn??total;
   const customerId=b.customerId?Number(b.customerId):undefined;
   if(paid<total){
     // Credit ("udhaar") sale — only allowed against a known customer, who is billed the shortfall.
     if(!customerId) throw new Error("Select a customer to record a credit (udhaar) sale — amount paid is less than total");
     await tx.customer.update({where:{id:customerId},data:{dueAmount:{increment:fromPaisa(toPaisa(total)-toPaisa(paid))}}});
     const cd=await tx.customer.findUniqueOrThrow({where:{id:customerId},select:{dueAmount:true}}); if(fromPaisa(toPaisa(cd.dueAmount))!==cd.dueAmount) await tx.customer.update({where:{id:customerId},data:{dueAmount:fromPaisa(toPaisa(cd.dueAmount))}});
   }
   const change=paid>total?paid-total:0;
   return tx.sale.create({data:{pharmacyId,invoiceNo,cashierId:session.id,customerId,subtotal,discount,tax,total,paid,change,paymentMethod:b.paymentMethod??"CASH",idempotencyKey,items:{create:items}} ,include:{items:{include:{medicine:true,batch:true}},cashier: { select: { id: true, name: true } },customer:true}});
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