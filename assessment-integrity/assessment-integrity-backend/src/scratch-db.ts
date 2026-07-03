import "dotenv/config";
import { prisma } from "./database/prisma";

async function main() {
  const targetUser = await prisma.user.findFirst({
    where: { email: "neelampallicharanbalaji14@gmail.com" }
  });
  console.log("TARGET USER IN DB:", JSON.stringify(targetUser, null, 2));

  const assessmentsCount = await prisma.assessment.count();
  console.log("TOTAL ASSESSMENTS COUNT IN DB:", assessmentsCount);

  const assessments = await prisma.assessment.findMany({
    select: {
      id: true,
      title: true,
      institutionName: true,
      published: true,
      attempts: {
        select: {
          id: true,
          status: true,
          integrityScore: true,
        }
      }
    }
  });
  console.log("ALL ASSESSMENTS:", JSON.stringify(assessments, null, 2));
}

main().catch(console.error).finally(() => prisma.$disconnect());
