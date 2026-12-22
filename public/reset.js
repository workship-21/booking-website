// Password reset page: the token arrives in the link after #
(() => {
  const $ = (id) => document.getElementById(id);
  const token = location.hash.slice(1);
  if (!token) { $("msg").textContent = "This link is missing its code. Please use the link from your email."; $("msg").className = "msg bad"; }
  $("f").addEventListener("submit", async (e) => {
    e.preventDefault();
    if ($("p1").value !== $("p2").value) { $("msg").textContent = "The two passwords don't match."; $("msg").className = "msg bad"; return; }
    $("go").disabled = true;
    try {
      const res = await fetch("/api/auth/reset", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token, password: $("p1").value }) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || "Something went wrong.");
      location.href = "/?reset=done";
    } catch (err) { $("msg").textContent = err.message; $("msg").className = "msg bad"; $("go").disabled = false; }
  });
})();
