import {NextResponse} from "next/server"; import {db} from "@/lib/prisma"; import {apiError} from "@/lib/api-error"; import {requirePermission} from "@/lib/authz"; import type {Prisma} from "@prisma/client";

export async function GET(){
  try{
    await requirePermission("purchases","view");
    const purchases=await db.purchase.findMany({
      include:{supplier:true,items:{include:{medicine:true,batch:true}}},
      orderBy:{id:"desc"},
      take:200,
    });
    return NextResponse.json(purchases);
  }catch(e){return apiError(e);}
}

export async function POST(req:Request){
 try{
 await requirePermission("purchases","add");
 const b=await req.json();
 if(!Array.isArray(b.items) || b.items.length===0){
   const e=new Error("At least one item is required") as Error & {status?:number}; e.status=400; throw e;
 }
 const supplierId=b.supplierId?Number(b.supplierId):undefined;
 if(supplierId!==undefined && (!Number.isInteger(supplierId) || supplierId<=0)){
   const e=new Error("Invalid supplier") as Error & {status?:number}; e.status=400; throw e;
 }
 const result=await db.$transaction(async (tx: Prisma.TransactionClient)=>{
   const items:any[]=[]; let total=0;
   for(const i of b.items){
     const medicineId=Number(i.medicineId);
     if(!Number.isInteger(medicineId) || medicineId<=0){
       const e=new Error("Invalid medicine selected") as Error & {status?:number}; e.status=400; throw e;
     }
     const med=await tx.medicine.findUnique({where:{id:medicineId}});
     if(!med) throw new Error("Medicine not found");
     const batchNumber=typeof i.batchNumber==="string"?i.batchNumber.trim():"";
     if(!batchNumber) throw new Error(`A batch number is required for ${med.name}`);
     const q=Number(i.quantity);
     const freeQty=Number(i.freeQuantity??0);
     const purchaseRate=Number(i.purchaseRate);
     const sellingRate=Number(i.sellingRate??i.purchaseRate??0);
     // Reject non-finite/non-integer/negative values explicitly — unvalidated input here would let a
     // negative quantity or rate masquerade as a "purchase" while actually decrementing stock or
     // corrupting totals/supplier balances (NaN also bypasses naive `<=0` comparisons).
     if(!Number.isFinite(q) || !Number.isInteger(q) || q<=0) throw new Error(`Invalid quantity for ${med.name}`);
     if(!Number.isFinite(freeQty) || !Number.isInteger(freeQty) || freeQty<0) throw new Error(`Invalid free quantity for ${med.name}`);
     if(!Number.isFinite(purchaseRate) || purchaseRate<0) throw new Error(`Invalid purchase rate for ${med.name}`);
     if(!Number.isFinite(sellingRate) || sellingRate<0) throw new Error(`Invalid selling rate for ${med.name}`);
     const expiryDate=new Date(i.expiryDate);
     if(Number.isNaN(expiryDate.getTime())) throw new Error(`Invalid expiry date for ${med.name}`);
     let batch=await tx.medicineBatch.findUnique({where:{medicineId_batchNumber:{medicineId:med.id,batchNumber}}});
     // Stock received = paid quantity + any free (bonus) quantity from the supplier; the free units cost nothing.
     // Note: MedicineBatch.supplierId reflects the MOST RECENT supplier for this batch number (it's
     // overwritten if the same batch number is restocked from a different supplier). This is only used
     // as a quick "current supplier" hint — the full, accurate multi-supplier history for a batch is
     // reconstructed from Purchase/PurchaseItem records (see /api/medicines/[id]), which are never overwritten.
     if(batch) batch=await tx.medicineBatch.update({where:{id:batch.id},data:{quantity:{increment:q+freeQty},freeQuantity:{increment:freeQty},purchaseRate,sellingRate,expiryDate,supplierId:supplierId}});
     else batch=await tx.medicineBatch.create({data:{medicineId:med.id,batchNumber,quantity:q+freeQty,freeQuantity:freeQty,purchaseRate,sellingRate,expiryDate,supplierId:supplierId}});
     const amount=q*purchaseRate; total+=amount;
     items.push({medicineId:med.id,batchId:batch.id,quantity:q,freeQuantity:freeQty,purchaseRate,sellingRate,amount});
     await tx.stockTransaction.create({data:{batchId:batch.id,type:"PURCHASE",quantity:q+freeQty,reference:"Purchase"}});
   }
   // `Math.max(0, NaN)` is NaN, not 0 — a non-numeric discount/vatRate would otherwise slip past the
   // old clamp and silently write NaN into netAmount/vatAmount (Postgres double precision accepts NaN
   // without erroring, so this would have corrupted stored financial totals rather than being rejected).
   const discountRaw=Number(b.discount??0);
   if(!Number.isFinite(discountRaw) || discountRaw<0) throw new Error("Discount must be a non-negative number");
   const discount=discountRaw;
   const vatRateRaw=Number(b.vatRate??0);
   if(!Number.isFinite(vatRateRaw) || vatRateRaw<0) throw new Error("VAT rate must be a non-negative number");
   const vatRate=vatRateRaw;
   const taxable=Math.max(0,total-discount);
   const vatAmount=Math.round(((taxable*vatRate)/100+Number.EPSILON)*100)/100;
   const netAmount=Math.round((taxable+vatAmount+Number.EPSILON)*100)/100;
   let paidAmount=Number(b.paidAmount??0);
   if(!Number.isFinite(paidAmount) || paidAmount<0) paidAmount=0;
   if(paidAmount>netAmount) paidAmount=netAmount;
   const invoiceNo=typeof b.invoiceNo==="string"&&b.invoiceNo.trim()?b.invoiceNo.trim():undefined;
   const purchase=await tx.purchase.create({data:{supplierId,invoiceNo,totalAmount:total,discount,vatAmount,netAmount,paidAmount,items:{create:items}}});
   if(supplierId){
     // Whatever wasn't paid in cash right now becomes what the shop owes this supplier (the "party").
     await tx.supplier.update({where:{id:supplierId},data:{dueAmount:{increment:netAmount-paidAmount}}});
     if(paidAmount>0){
       await tx.supplierPayment.create({data:{supplierId,purchaseId:purchase.id,amount:paidAmount,note:"Cash paid at purchase"}});
     }
   }
   return purchase;
 }); return NextResponse.json(result,{status:201});
 }catch(e){return apiError(e);}
}