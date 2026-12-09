import React from "react";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import App from "./App";

jest.mock("axios", () => ({ defaults: { headers: { common: {} } } }));
jest.mock("react-oidc-context", () => ({
	useAuth: () => ({ isAuthenticated: false, isLoading: false }),
}));
jest.mock("./ProductsPage", () => () => <div>Live catalogue</div>);

test.each(["/products", "/products/"])("allows signed-out browsing at %s", (path) => {
	render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>);
	expect(screen.getByText("Live catalogue")).toBeInTheDocument();
	expect(screen.getByText("Guest access")).toBeInTheDocument();
	expect(screen.getByRole("button", { name: /^Sign in$/ })).toBeInTheDocument();
	expect(screen.queryByText("Continue as guest")).not.toBeInTheDocument();
});

test.each(["/favorites", "/receipts", "/admin/schedules"])("requires sign-in at %s", (path) => {
	render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>);
	expect(screen.getByRole("button", { name: "Sign in / Register" })).toBeInTheDocument();
	expect(screen.queryByText("Live catalogue")).not.toBeInTheDocument();
});
