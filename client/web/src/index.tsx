export {};

if (window.location.pathname === "/") {
	const browse = document.querySelector<HTMLAnchorElement>(".home-action");
	const handoff = document.getElementById("catalogue-handoff");
	if (browse && handoff) {
		const page = document.documentElement;
		const exitDuration = 140;
		let entering = false;
		let touchStart: Touch | undefined;

		const enterCatalogue = () => {
			if (entering) return;
			entering = true;
			window.removeEventListener("scroll", enterAtHandoff);
			const openCatalogue = () => window.location.assign(browse.href);
			if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
				openCatalogue();
				return;
			}
			page.style.setProperty("--pp-catalogue-exit-duration", `${exitDuration}ms`);
			page.classList.add("home-entering-catalogue");
			window.setTimeout(openCatalogue, exitDuration);
		};

		const enterAtHandoff = () => {
			if (handoff.getBoundingClientRect().top < window.innerHeight) enterCatalogue();
		};

		// Only arm navigation after a deliberate downward gesture, including after Back.
		const browseOnScroll = () => {
			if (entering) return;
			window.addEventListener("scroll", enterAtHandoff, { passive: true });
			enterAtHandoff();
		};

		browse.addEventListener("click", (event) => {
			if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
			event.preventDefault();
			enterCatalogue();
		});
		window.addEventListener("wheel", (event) => {
			if (event.deltaY > 0 && !event.ctrlKey) browseOnScroll();
		}, { passive: true });
		window.addEventListener("touchstart", (event) => {
			touchStart = event.touches.length === 1 ? event.touches[0] : undefined;
		}, { passive: true });
		window.addEventListener("touchmove", (event) => {
			if (!touchStart || event.touches.length !== 1) return;
			const point = event.touches[0];
			const down = touchStart.clientY - point.clientY;
			if (down > 24 && down > Math.abs(touchStart.clientX - point.clientX)) browseOnScroll();
		}, { passive: true });
		window.addEventListener("keydown", (event) => {
			if (event.target !== document.body && event.target !== document.documentElement) return;
			if (["ArrowDown", "PageDown", "End"].includes(event.key) || (event.key === " " && !event.shiftKey)) {
				browseOnScroll();
			}
		});
		window.addEventListener("pageshow", (event) => {
			if (!event.persisted) return;
			entering = false;
			page.classList.remove("home-entering-catalogue");
			window.removeEventListener("scroll", enterAtHandoff);
		});

		const prefetchCatalogue = () => {
			const connection = (navigator as Navigator & {
				connection?: { saveData?: boolean; effectiveType?: string };
			}).connection;
			if (entering || document.hidden || !navigator.onLine || connection?.saveData) return;
			if (connection?.effectiveType === "slow-2g" || connection?.effectiveType === "2g") return;
			void import("./api/products")
				.then(({ prefetchProducts }) => {
					if (!entering && !document.hidden) return prefetchProducts();
				})
				.catch(() => {});
		};
		const schedulePrefetch = () => {
			window.setTimeout(() => {
				if (typeof window.requestIdleCallback === "function") {
					window.requestIdleCallback(prefetchCatalogue);
				} else {
					prefetchCatalogue();
				}
			}, 700);
		};
		if (document.readyState === "complete") schedulePrefetch();
		else window.addEventListener("load", schedulePrefetch, { once: true });
	}
} else {
	void import("./mountApp");
}
