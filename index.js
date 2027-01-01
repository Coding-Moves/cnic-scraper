import express from "express";
import { createApp } from "./api/server.mjs";

export default createApp({ app: express() });
