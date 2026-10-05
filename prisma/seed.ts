import {db} from "../lib/prisma";
import bcrypt from "bcryptjs";
async function main(){await db.shopSettings.upsert({where:{id:1},create:{id:1,name:"Himalayan Care Pharmacy",address:"Besishahar, Lamjung, Nepal",phone:"9800000000",panVat:"600123456",vatRate:0},update:{}});
const adminHash=await bcrypt.hash("admin123",10);
// mustChangePassword: true forces the mandatory change-password flow on this account's first login,
// since "admin123" is a known default. Set explicitly here (in addition to the schema's own default)
// so seeding doesn't depend on the generated client picking the default up.
await db.user.upsert({where:{username:"admin"},create:{name:"Administrator",username:"admin",passwordHash:adminHash,role:"ADMIN",mustChangePassword:true},update:{}});
// No demo/sample medicines are seeded here, and none should be added elsewhere in the app either —
// the admin account adds real stock from the Medicines page. If an older database already has demo
// medicines left over from before this rule, see prisma/cleanup-demo.ts for a safe, targeted removal.
}
main().then(()=>db.$disconnect());