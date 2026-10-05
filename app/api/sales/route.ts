import {NextResponse} from "next/server"; import {db} from "@/lib/prisma"; import {requirePermission,omitCostFields,canSeeProfit} from "@/lib/authz"; import {apiError} from "@/lib/api-error"; import type {Prisma} from "@prisma/client";

export async function GET(req: Request) {
  try {
    const ctx = await requirePermission("salesHistory", "view");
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
      include: { customer: true, cashier: true, items: true },
      orderBy: { id: "desc" },
      take: 200,
    });
    // Each sale item stores the buy rate at time of sale (selling rate - buy rate = profit), so strip it
    // unless this user is allowed to see profit.
    return NextResponse.json(canSeeProfit(ctx.permissions) ? sales : omitCostFields(sales));
  } catch (e) {
    return apiError(e);
  }
}

export async function POST(req:Request){
 try{
 const ctx=await requirePermission("billing","add"); const session=ctx.user;
 const b=await req.json();
 if(!Array.isArray(b.items) || b.items.length===0){
   const e=new Error("At least one item is required") as Error & {status?:number}; e.status=400; throw e;
 }
 const result=await db.$transaction(async (tx: Prisma.TransactionClient)=>{
   const settings=await tx.shopSettings.findUnique({where:{id:1}});
   // Generate the invoice number from the database's own sequence rather than "last row's id + 1" —
   // two concurrent sales reading the same "last" row would otherwise compute the SAME invoiceNo and
   // one would fail on the unique constraint. nextval() on Postgres's own backing sequence is atomic
   // and collision-free even under heavy concurrency, and we reuse the same value as the row's id so
   // id and invoiceNo always agree.
   const seqRows=await tx.$queryRaw<{nextval: bigint}[]>`SELECT nextval(pg_get_serial_sequence('"Sale"', 'id')) as nextval`;
   const newId=Number(seqRows[0].nextval);
   const invoiceNo=`INV-${String(newId).padStart(5,"0")}`;
   let subtotal=0; const items:any[]=[];
   for(const i of b.items){
     const medicineId=Number(i.medicineId);
     if(!Number.isInteger(medicineId) || medicineId<=0){
       const e=new Error("Invalid medicine selected") as Error & {status?:number}; e.status=400; throw e;
     }
     const med=await tx.medicine.findUnique({where:{id:medicineId},include:{batches:true}});
     if(!med) throw new Error("Medicine not found");
     let batch=i.batchId?med.batches.find((x:any)=>x.id===Number(i.batchId)):med.batches.filter((x:any)=>x.quantity>0).sort((a:any,c:any)=>a.expiryDate.getTime()-c.expiryDate.getTime())[0];
     if(!batch) throw new Error(`No stock for ${med.name}`);
     if(batch.expiryDate < new Date() && !settings?.allowExpiredSales) throw new Error(`Expired batch cannot be sold: ${batch.batchNumber}`);
     const q=Number(i.quantity);
     // Reject non-finite/non-integer/non-positive quantities explicitly — NaN fails both `q<=0` and
     // `batch.quantity<q` comparisons (NaN comparisons are always false), so the old check silently
     // let a NaN quantity slip through and corrupt the stock decrement and the money totals.
     if(!Number.isFinite(q) || !Number.isInteger(q) || q<=0) throw new Error(`Invalid quantity for ${med.name}`);
     const amount=q*batch.sellingRate; subtotal+=amount;
     // Atomic, race-safe stock decrement: the WHERE clause's `quantity: { gte: q }` is re-evaluated by
     // Postgres at the moment of the actual row-locked UPDATE, not against a stale snapshot read — so
     // two concurrent sales for the same last units of stock cannot both succeed (one's updateMany
     // affects 0 rows and is rejected), which a plain read-then-write check cannot guarantee.
     const dec=await tx.medicineBatch.updateMany({where:{id:batch.id,quantity:{gte:q}},data:{quantity:{decrement:q}}});
     if(dec.count===0) throw new Error(`Insufficient stock for ${med.name} (batch ${batch.batchNumber})`);
     await tx.stockTransaction.create({data:{batchId:batch.id,type:"SALE",quantity:-q,reference:invoiceNo}});
     items.push({medicineId:med.id,batchId:batch.id,quantity:q,sellingRate:batch.sellingRate,purchaseRate:batch.purchaseRate,amount});
   }
   // Round every money figure to the nearest paisa (2 decimals) before comparing or storing.
   // Percentage-based VAT math (e.g. 13%) doesn't divide evenly in floating point, so comparing
   // raw unrounded floats (paid < total) can wrongly flag a full payment as short by a fraction of a paisa.
   const round2=(n:number)=>Math.round((n+Number.EPSILON)*100)/100;
   const discount=round2(Number(b.discount??0));
   if(!Number.isFinite(discount) || discount<0) throw new Error("Discount must be a non-negative number");
   if(discount>subtotal) throw new Error("Discount cannot exceed the subtotal");
   const vatRate=settings?.vatRate??0;
   const tax=round2((subtotal-discount)*vatRate/100), total=round2(subtotal-discount+tax);
   const paidRaw=Number(b.paid??total);
   if(!Number.isFinite(paidRaw) || paidRaw<0) throw new Error("Paid amount must be a non-negative number");
   const paid=round2(paidRaw);
   const customerId=b.customerId?Number(b.customerId):undefined;
   if(customerId!==undefined && (!Number.isInteger(customerId) || customerId<=0)) throw new Error("Invalid customer");
   if(paid<total){
     // Credit ("udhaar") sale — only allowed against a known customer, who is billed the shortfall.
     if(!customerId) throw new Error("Select a customer to record a credit (udhaar) sale — amount paid is less than total");
     await tx.customer.update({where:{id:customerId},data:{dueAmount:{increment:round2(total-paid)}}});
   }
   const change=paid>total?round2(paid-total):0;
   const paymentMethod=["CASH","CARD","BANK","WALLET"].includes(b.paymentMethod) ? b.paymentMethod : "CASH";
   return tx.sale.create({data:{id:newId,invoiceNo,cashierId:session.id,customerId,subtotal,discount,tax,total,paid,change,paymentMethod,items:{create:items}} ,include:{items:{include:{medicine:true,batch:true}},cashier:true,customer:true}});
 });
 return NextResponse.json(canSeeProfit(ctx.permissions)?result:omitCostFields(result),{status:201});
 }catch(e){return apiError(e);}
}