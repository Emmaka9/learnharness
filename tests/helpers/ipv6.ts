import net from "node:net";

/** A skip reason when this machine cannot listen on IPv6 loopback, else false.
 * Some containers have no IPv6 at all. */
export const NO_IPV6: string | false = await new Promise((resolve) => {
	const probe = net.createServer();
	probe.once("error", () => resolve("no IPv6 loopback on this machine"));
	probe.listen(0, "::1", () => probe.close(() => resolve(false)));
});
