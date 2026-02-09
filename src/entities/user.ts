import { Column, Entity, PrimaryGeneratedColumn } from "typeorm";

@Entity("users")
export class User {

    @PrimaryGeneratedColumn("uuid")
    id!: string;

    @Column({ type: "varchar" })
    username!: string;

    @Column({ type: "varchar" })
    ipAddress!: string;

    @Column({ type: "enum", enum: ['online', 'offline'], default: 'online' })
    status!: 'online' | 'offline';
}