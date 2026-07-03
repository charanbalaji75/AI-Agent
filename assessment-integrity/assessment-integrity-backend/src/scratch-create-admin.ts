import { prisma } from "./database";
import { hashPassword } from "better-auth/crypto";

async function main() {
  const email = "neelampallicharanbalaji14@gmail.com";
  const password = "Charan@123";
  
  console.log(`[Admin Seed] Ensuring administrator account exists: ${email}`);
  
  const hashedPassword = await hashPassword(password);
  
  // Find or create user
  let user = await prisma.user.findUnique({
    where: { email }
  });
  
  if (user) {
    console.log(`[Admin Seed] User exists. Updating role to admin.`);
    user = await prisma.user.update({
      where: { email },
      data: {
        role: "admin",
        name: "Charan Balaji Admin"
      }
    });
  } else {
    console.log(`[Admin Seed] User does not exist. Creating new user.`);
    user = await prisma.user.create({
      data: {
        email,
        name: "Charan Balaji Admin",
        role: "admin",
        emailVerified: true,
        institutionName: "SRM University AP",
        department: "Administration",
        academicId: "ADM-001"
      }
    });
  }
  
  // Find or create credential account
  const account = await prisma.account.findFirst({
    where: {
      userId: user.id,
      providerId: "credential"
    }
  });
  
  if (account) {
    console.log(`[Admin Seed] Credential account exists. Updating password.`);
    await prisma.account.update({
      where: { id: account.id },
      data: {
        password: hashedPassword,
        accountId: email
      }
    });
  } else {
    console.log(`[Admin Seed] Creating new credential account.`);
    await prisma.account.create({
      data: {
        userId: user.id,
        accountId: email,
        providerId: "credential",
        password: hashedPassword
      }
    });
  }
  
  console.log(`[Admin Seed] Successfully configured admin user!`);
}

main()
  .catch(err => {
    console.error(`[Admin Seed] Error:`, err);
    process.exit(1);
  })
  .finally(() => {
    process.exit(0);
  });
