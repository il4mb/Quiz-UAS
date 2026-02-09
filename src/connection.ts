import path from "path";
import { DataSource } from "typeorm";
import { Room } from "./entities/room";
import { User } from "./entities/user";

const database = path.join(process.cwd(), "database.sqlite");

const sources = new DataSource({
    type: "sqlite",
    database: database,
    synchronize: true,
    entities: [
        Room,
        User
    ]
});

try {
    await sources.initialize()
    console.log("Data Source has been initialized!")
} catch (error) {
    console.error("Error during Data Source initialization", error)
}

export { sources };