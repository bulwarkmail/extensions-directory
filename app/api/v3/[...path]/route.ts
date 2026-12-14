import { router } from "@/lib/api/router";
import { v3Routes } from "@/lib/api/v3";

// /api/v3: the post-quantum keyring and signature documents. See lib/api/v3.ts.
const dispatch = router(v3Routes, "/api/v3");

export const GET = dispatch("GET");
