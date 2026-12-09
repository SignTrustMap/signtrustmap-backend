import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';

@Entity('sign_confirmations')
export class SignConfirmationEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'sign_id', type: 'uuid' })
  signId: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  @Column({ name: 'is_present', type: 'boolean' })
  isPresent: boolean;

  @Column({ name: 'navigation_session_id', type: 'uuid', nullable: true })
  navigationSessionId?: string | null;

  @Column({ type: 'double precision', nullable: true })
  latitude?: number | null;

  @Column({ type: 'double precision', nullable: true })
  longitude?: number | null;

  @Column({ name: 'report_type', type: 'varchar', length: 30, nullable: true })
  reportType?: string | null;

  @Column({ type: 'text', nullable: true })
  note?: string | null;

  @Column({ name: 'credits_awarded', type: 'int', default: 0 })
  creditsAwarded: number;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
