import { prisma } from "./database";
import { hashPassword } from "better-auth/crypto";

async function main() {
  const oldEmail = "charanbalajineelampalli752005@gmail.com";
  const email = "charanbalajineelampalli752005@srmap.edu.in";
  const password = "12345678";
  
  console.log(`[Seed Script] Cleaning up old email: ${oldEmail}`);
  await prisma.user.deleteMany({
    where: { email: oldEmail }
  });

  console.log(`[Seed Script] Initializing account seed for ${email} with role: faculty`);
  
  const hashedPassword = await hashPassword(password);
  
  // Find or create user
  let user = await prisma.user.findUnique({
    where: { email }
  });
  
  if (user) {
    console.log(`[Seed Script] User exists. Upgrading role to faculty.`);
    user = await prisma.user.update({
      where: { email },
      data: {
        role: "faculty",
        department: "Computer Science & Engineering",
        section: "CSE-A, CSE-B" // Preset sections
      }
    });
  } else {
    console.log(`[Seed Script] User does not exist. Creating new user.`);
    user = await prisma.user.create({
      data: {
        email,
        name: "Neelampalli Charan Balaji",
        role: "faculty",
        emailVerified: true,
        institutionName: "SRM University AP",
        department: "Computer Science & Engineering",
        academicId: "FAC-752005",
        section: "CSE-A, CSE-B" // Preset sections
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
    console.log(`[Seed Script] Credential account exists. Updating password.`);
    await prisma.account.update({
      where: { id: account.id },
      data: {
        password: hashedPassword,
        accountId: email
      }
    });
  } else {
    console.log(`[Seed Script] Creating new credential account.`);
    await prisma.account.create({
      data: {
        userId: user.id,
        accountId: email,
        providerId: "credential",
        password: hashedPassword
      }
    });
  }
  
  console.log(`[Seed Script] Successfully configured ${email} as faculty!`);
}

main()
  .catch(err => {
    console.error(`[Seed Script] Error seeding account:`, err);
    process.exit(1);
  })
  .finally(() => {
    process.exit(0);
  });
