# Example Workflow: Add a Login Endpoint

This document walks through a complete Delegation Mode session using the
Claude Codex Bridge plugin.  Every step maps to a specific phase of the
workflow described in the architecture.

---

## Scenario

**User request:**
> "Add a POST /auth/login endpoint that validates an email + password,
>  checks the user in the database, and returns a signed JWT token."

---

## Step 1 – Claude Analyzes the Request

Claude reads the request and identifies:

- Desired file: `src/routes/auth.ts` (doesn't exist yet)
- Related files: user model, JWT utilities, Express router
- Language: TypeScript
- Constraints: follow existing patterns, no new dependencies

---

## Step 2 – Claude Builds the Task Specification

Before calling any tool, Claude prepares the structured specification:

```json
{
  "goal": "Add POST /auth/login endpoint",
  "target_file": "src/routes/auth.ts",
  "language": "typescript",
  "requirements": [
    "Accept { email, password } in the request body",
    "Validate that both fields are present and non-empty",
    "Look up the user by email using the existing User model",
    "Compare the provided password using the existing comparePassword helper",
    "Sign and return a JWT using the existing signToken utility",
    "Return 400 for missing fields, 401 for bad credentials, 200 with token on success"
  ],
  "constraints": [
    "Follow the Express router pattern in src/routes/users.ts",
    "Do not introduce new npm dependencies",
    "Use async/await with try/catch error handling",
    "Export the router as the default export"
  ]
}
```

---

## Step 3 – Claude Calls `get_context`

**Tool call:**
```json
{
  "task_description": "Add login endpoint that validates email and password and returns JWT",
  "limit": 3
}
```

**Plugin response:**
```json
{
  "context_files": [
    {
      "file": "src/routes/users.ts",
      "summary": "Express routes handling user CRUD operations",
      "snippet": "import { Router } from 'express';\nimport { User } from '../models/user';\n\nconst router = Router();\n\nrouter.post('/', async (req, res) => {\n  try {\n    const user = await User.create(req.body);\n    res.status(201).json(user);\n  } catch (err) {\n    res.status(500).json({ error: 'Server error' });\n  }\n});\n\nexport default router;",
      "relevance_score": 4.12
    },
    {
      "file": "src/models/user.ts",
      "summary": "Mongoose User model with comparePassword method",
      "snippet": "import mongoose, { Schema, Document } from 'mongoose';\n\nexport interface IUser extends Document {\n  email: string;\n  password: string;\n  comparePassword(candidate: string): Promise<boolean>;\n}\n\nconst UserSchema = new Schema<IUser>({\n  email: { type: String, required: true, unique: true },\n  password: { type: String, required: true },\n});\n\nexport const User = mongoose.model<IUser>('User', UserSchema);",
      "relevance_score": 3.55
    },
    {
      "file": "src/utils/jwt.ts",
      "summary": "JWT sign and verify utilities",
      "snippet": "import jwt from 'jsonwebtoken';\n\nexport function signToken(userId: string): string {\n  return jwt.sign({ id: userId }, process.env.JWT_SECRET!, { expiresIn: '7d' });\n}\n\nexport function verifyToken(token: string) {\n  return jwt.verify(token, process.env.JWT_SECRET!);\n}",
      "relevance_score": 2.80
    }
  ],
  "target_file_prediction": "src/routes/auth.ts",
  "prediction_confidence": "medium",
  "prediction_reason": "Highest keyword-overlap score (3.80)."
}
```

---

## Step 4 – Claude Reviews Context and Calls `codex_generate`

Claude inspects the context, confirms the patterns it will follow, then
delegates generation:

**Tool call:**
```json
{
  "task_spec": {
    "goal": "Add POST /auth/login endpoint",
    "target_file": "src/routes/auth.ts",
    "language": "typescript",
    "requirements": [
      "Accept { email, password } in the request body",
      "Validate that both fields are present and non-empty",
      "Look up the user by email using the existing User model",
      "Compare the provided password using the existing comparePassword helper",
      "Sign and return a JWT using the existing signToken utility",
      "Return 400 for missing fields, 401 for bad credentials, 200 with token on success"
    ],
    "constraints": [
      "Follow the Express router pattern in src/routes/users.ts",
      "Do not introduce new npm dependencies",
      "Use async/await with try/catch error handling",
      "Export the router as the default export"
    ]
  },
  "context_files": [
    {
      "file": "src/routes/users.ts",
      "snippet": "import { Router } from 'express';\nimport { User } from '../models/user';\n..."
    },
    {
      "file": "src/models/user.ts",
      "snippet": "export interface IUser extends Document { email: string; ... }"
    },
    {
      "file": "src/utils/jwt.ts",
      "snippet": "export function signToken(userId: string): string { ... }"
    }
  ],
  "target_file": "src/routes/auth.ts"
}
```

**Plugin response:**
```json
{
  "generated_code": "import { Router, Request, Response } from 'express';\nimport { User } from '../models/user';\nimport { signToken } from '../utils/jwt';\n\nconst router = Router();\n\nrouter.post('/login', async (req: Request, res: Response) => {\n  const { email, password } = req.body;\n\n  if (!email || !password) {\n    return res.status(400).json({ error: 'Email and password are required.' });\n  }\n\n  try {\n    const user = await User.findOne({ email });\n    if (!user) {\n      return res.status(401).json({ error: 'Invalid credentials.' });\n    }\n\n    const isValid = await user.comparePassword(password);\n    if (!isValid) {\n      return res.status(401).json({ error: 'Invalid credentials.' });\n    }\n\n    const token = signToken(user.id as string);\n    return res.status(200).json({ token });\n  } catch (err) {\n    return res.status(500).json({ error: 'Server error.' });\n  }\n});\n\nexport default router;",
  "notes": "Followed the async/await + try/catch pattern from users.ts. Used IUser.comparePassword for secure comparison. Token signed with signToken from jwt.ts. Errors never leak whether the user exists vs password mismatch (both return 401).",
  "patch": "FILE: src/routes/auth.ts\nACTION: create\n\nPATCH:\nimport { Router, Request, Response } from 'express';\nimport { User } from '../models/user';\nimport { signToken } from '../utils/jwt';\n\nconst router = Router();\n\nrouter.post('/login', async (req: Request, res: Response) => {\n  const { email, password } = req.body;\n\n  if (!email || !password) {\n    return res.status(400).json({ error: 'Email and password are required.' });\n  }\n\n  try {\n    const user = await User.findOne({ email });\n    if (!user) {\n      return res.status(401).json({ error: 'Invalid credentials.' });\n    }\n\n    const isValid = await user.comparePassword(password);\n    if (!isValid) {\n      return res.status(401).json({ error: 'Invalid credentials.' });\n    }\n\n    const token = signToken(user.id as string);\n    return res.status(200).json({ token });\n  } catch (err) {\n    return res.status(500).json({ error: 'Server error.' });\n  }\n});\n\nexport default router;"
}
```

---

## Step 5 – Claude Reviews the Generated Code

Claude inspects the `generated_code` and `notes` sections and validates:

- ✅ Follows existing router pattern
- ✅ No new dependencies added
- ✅ Constant-time error response (no user-enumeration risk)
- ✅ Uses existing `comparePassword` and `signToken` helpers

Claude may optionally refine the code here (e.g. add input sanitisation) and
update the patch string before applying.

---

## Step 6 – Claude Calls `apply_patch` (dry run first)

**Dry-run validation:**
```json
{
  "patch": "FILE: src/routes/auth.ts\nACTION: create\n\nPATCH:\nimport { Router ...",
  "dry_run": true
}
```

**Response:**
```json
{
  "success": true,
  "message": "Dry-run validation passed.",
  "preview": "FILE: src/routes/auth.ts  ACTION: create\n────────────────────────────────────────────────────────────\n+ import { Router, Request, Response } from 'express';\n+ import { User } from '../models/user';\n..."
}
```

**Apply for real:**
```json
{
  "patch": "FILE: src/routes/auth.ts\nACTION: create\n\nPATCH:\nimport { Router ...",
  "dry_run": false
}
```

**Response:**
```json
{
  "success": true,
  "message": "Patch applied successfully to src/routes/auth.ts."
}
```

---

## Result

The file `src/routes/auth.ts` has been created with a production-ready
login endpoint that:

- Validates inputs
- Checks credentials securely
- Returns a signed JWT
- Follows the project's existing code patterns
- Introduces zero new dependencies

Claude then informs the user of the change and suggests registering the router
in `src/app.ts`:

```typescript
import authRouter from './routes/auth';
app.use('/auth', authRouter);
```
