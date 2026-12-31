# How the questions think: five patterns

Written by me, without AI, after reading the guide's three sample questions (section 7). For each pattern: what it means in one sentence, and one moment from my own bootcamp work where I did it.

## 1. Fix the cause, not the symptom
- What it means (my words): Sirf error ko chhupane ke bajaye uski asal wajah dhoond kar theek karna. (Find and fix the real cause instead of only hiding the error.)
- My moment (step and file): Step 17: the evals showed the model was choosing the wrong tool. I fixed the tool descriptions and tested again (step-17-testing-and-observability/NOTES.md, C1 to C6).

## 2. Put the fix where it is read
- What it means (my words): Fix us jagah lagana jahan se model information leta hai, jaise tool description, schema ya error message. (Put the fix where the model reads: the tool description, schema or error message.)
- My moment (step and file): Step 02: I built a bad tool and a good tool and made the tool descriptions better (step-02-tool-design/TOOL-DESIGN.md).

## 3. Enforce in code what must always hold
- What it means (my words): Jo security rules hamesha follow hone chahiye, unhein prompt ke bajaye code ya database mein enforce karna. (Rules that must always hold go in code or the database, not in a prompt.)
- My moment (step and file): Step 06: I added Row-Level Security (step-06-neon-production/db/migrations/0006_row_level_security.sql). Step 16: I implemented security guardrails (step-16-security-hardening/SECURITY.md).

## 4. Measure before and after
- What it means (my words): Kisi bhi change ko successful kehne se pehle uska result pehle aur baad mein test karke compare karna. (Before calling a change a success, test it before and after and compare.)
- My moment (step and file): Step 08: I made evals/baseline.json and CI compared the scores before and after (step-08-semantic-search-pgvector/evals/baseline.json, .github/workflows/step-08.yml).

## 5. Least privilege, and identity from a trusted source
- What it means (my words): Har user ko sirf zaroori permissions deni chahiye aur company ki identity trusted sign-in se verify karni chahiye, model ya tool input se nahi. (Give each user only the rights they need, and take the company from the verified sign-in, never from the model or tool input.)
- My moment (step and file): Steps 04 and 07: I built authentication and multi-tenancy. The company ID comes from the sign-in, never from chat input (step-04-auth/, step-07-multi-tenancy/TENANCY.md).
